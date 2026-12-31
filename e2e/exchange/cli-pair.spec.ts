import { expect, test as base, type Locator, type Page } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import EventEmitter from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { openSyncPanel } from '../core/queue-editor';
import {
    closeVaultReceipts, expandDeviceOptions, expandMembers, expandVaultDetails,
    meshSetup, openVaultReceipts, selectMeshTab, vaultReceipts, vaultSummary
} from '../core/vault-utilities';
import { version as headlessVersion } from '../../companions/headless/package.json';

const password = 'disposable fixture';
const vaultName = 'Empty fixture';
const deviceName = 'Headless';
const localAlias = 'Personal backup node';
const browserName = 'Test browser';
// An enabled browser keeps trying to find a stopped peer. A paused sync or an
// offline browser would not exercise the reconnect path.
const unavailablePeer = /^(disconnected|discovering|connecting|failed)$/;
const deliveryEvents = new Set([
    'discovery.started', 'webrtc.direct', 'webrtc.relay', 'peer.online', 'peer.offline',
    'snapshot.saved', 'snapshot.unchanged', 'snapshot.confirmed'
]);
const removalEvents = new Set([
    ...deliveryEvents, 'node.started', 'node.stopped', 'pairing.started', 'membership.removed',
    'membership.notice_retry', 'snapshot.requested', 'snapshot.declined', 'snapshot.failed'
]);

// Expose only known event names to Playwright, never diagnostic lines or their metadata.
function deliveryHistory(profile: string, events = deliveryEvents): string[] {
    const lines = readFileSync(join(profile, 'diagnostics.jsonl'), 'utf8').split('\n');
    const history: string[] = [];
    for (const line of lines.slice(0, -1)) {
        let event: unknown;
        try { event = JSON.parse(line)?.event; }
        catch { throw Error('Invalid Headless diagnostic record'); }
        if (typeof event === 'string' && events.has(event)) history.push(event);
    }
    return history;
}

function startNode(executable: string, config: string) {
    const child = spawn(executable, ['start', '--config', config], { stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    let failed = false, paired = false, online = false;
    let code: string | undefined;
    const snapshots = { saved: 0, unchanged: 0 };
    child.once('error', () => { failed = true; });
    child.stdin.once('error', () => { failed = true; });
    // Narrow to Node's emitter alongside the browser events shim in the shared TS project.
    if (!(child.stdout instanceof EventEmitter)) throw Error('Missing Headless output stream');
    // Never include the invitation, comparison code or unfiltered CLI output in a report.
    createInterface({ input: child.stdout }).on('line', line => {
        code ??= /^Compare code: ([a-fA-F0-9]{5} [a-fA-F0-9]{5})$/.exec(line)?.[1];
        if (line === 'Device paired.') paired = true;
        if (line === 'Peer online.') online = true;
        if (line === 'Peer offline.') online = false;
        if (line === 'Snapshot saved.') snapshots.saved++;
        if (line === 'Snapshot unchanged.') snapshots.unchanged++;
    });
    function waitFor(message: string, condition: () => boolean, timeout = 90_000) {
        return expect.poll(() => {
            if (failed || child.exitCode !== null || child.signalCode !== null) {
                const reason = child.signalCode ?? (child.exitCode === null ? 'stream error' : `exit ${child.exitCode}`);
                throw Error(`Headless stopped during "${message}" (${reason})`);
            }
            return condition();
        }, { timeout, message }).toBe(true);
    }
    return {
        async suspend(verify: () => Promise<void>) {
            const before = snapshots.unchanged;
            if (!child.kill('SIGSTOP')) throw Error('Could not pause the fixture');
            try {
                await verify();
            } finally {
                if (!child.kill('SIGCONT')) throw Error('Could not resume the fixture');
            }
            const started = Date.now();
            await waitFor('Waiting for automatic recovery and deduplication',
                () => online && snapshots.unchanged > before, 130_000);
            console.log('Reconnected and verified unchanged backup after resume in ms', Date.now() - started);
        },
        async expectStopped() {
            await expect.poll(() => child.exitCode, { timeout: 15_000,
                message: 'Waiting for unpair to stop the running node' }).toBe(0);
        },
        async expectRemoved(timeout: number) {
            await expect.poll(() => child.exitCode, { timeout,
                message: 'Waiting for Headless to stop after removal by the owner' }).toBe(1);
            await closed;
            if (failed || child.signalCode !== null) throw Error('Unexpected Headless process failure');
        },
        invitation(path: string) {
            return waitFor('Waiting for a new invitation', () =>
                (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0, 20_000);
        },
        async compare(displayed: string) {
            await waitFor('Waiting for the CLI prompt', () => !!code, 30_000);
            if (!code || code !== displayed) throw Error('The two comparison codes differ');
        },
        confirm() {
            return new Promise<void>(resolve => child.stdin.end('yes\n', resolve));
        },
        paired() {
            return waitFor('Waiting for pairing to complete', () => paired, 45_000);
        },
        online() {
            return waitFor('Waiting for the paired browser to connect', () => online);
        },
        snapshot(expected: 'saved' | 'unchanged') {
            return waitFor('Waiting for the shared vault to reach the store', () => snapshots[expected] > 0);
        },
        async stop() {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
            try { await closed; }
            finally { clearTimeout(timeout); }
            if (failed || child.exitCode !== 0) throw Error('Headless node did not shut down cleanly');
        }
    };
}

async function verifyKdbx(directory: string, title?: string) {
    function readCopy() {
        const files = readdirSync(directory, { withFileTypes: true }).filter(file => /\.kdbx$/i.test(file.name));
        if (files.length !== 1 || !files[0].isFile() || !files[0].name.includes(vaultName)) {
            throw Error('Expected one standalone KDBX named for the shared vault');
        }
        return { name: files[0].name, bytes: readFileSync(join(directory, files[0].name)) };
    }
    const copy = readCopy();
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const credentials = new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
    const db = await kdbx.Kdbx.load(Uint8Array.from(copy.bytes).buffer, credentials)
        .catch(() => { throw Error('Could not reopen the standalone KDBX with the original vault password'); });
    const entries = db.groups.flatMap(group => [...group.allEntries()]);
    if (db.meta.name !== vaultName || entries.length !== (title === undefined ? 0 : 1) ||
        (title !== undefined && entries[0].fields.get('Title') !== title)) {
        throw Error('Unexpected contents in the standalone KDBX');
    }
    // Keep filenames, bytes and decrypted fields out of assertion reports.
    return function checkUnchanged() {
        const current = readCopy();
        if (current.name !== copy.name || !current.bytes.equals(copy.bytes)) {
            throw Error('The standalone KDBX changed without a new revision');
        }
    };
}

function nodeFixture(executable: string, root: string) {
    const profile = join(root, 'profile');
    const store = join(root, 'store');
    const invitationFile = join(root, 'invite.kwx-pair');
    const config = join(root, 'node.json');
    writeFileSync(config, JSON.stringify({ dir: root, invitationFile }), { mode: 0o600, flag: 'wx' });
    function run(...args: string[]) {
        const result = spawnSync(executable, args, {
            stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
            timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 4096
        });
        if (result.error || result.status !== 0) throw Error('CLI command failed: ' + args[0]);
        return result.stdout.trim();
    }
    let node: ReturnType<typeof startNode> | undefined;
    return {
        invitationFile,
        verifyExport(title?: string) {
            return verifyKdbx(join(root, 'backups'), title);
        },
        start() {
            if (node) throw Error('The previous node is still running');
            node = startNode(executable, config);
            return node;
        },
        async stop() {
            const active = node;
            node = undefined;
            await active?.stop();
        },
        async restartAfterRemoval(timeout: number) {
            const offset = deliveryHistory(profile, removalEvents).length;
            await this.start().expectRemoved(timeout);
            node = undefined;
            return deliveryHistory(profile, removalEvents).slice(offset);
        },
        unpair() {
            run('unpair', '--config', config);
        },
        checkDevices(count: number) {
            if (run('devices', '--profile', profile) !== 'Saved devices: ' + count + '.') {
                throw Error('Unexpected number of saved device links');
            }
        },
        checkEmpty() {
            if (run('status', store) !== 'Stored: 0 vaults, 0 revisions, 0 ciphertext bytes.') {
                throw Error('The store should be empty before sharing');
            }
        },
        async directSession(catalog: 'empty' | 'restored', after?: number) {
            if (after !== undefined) {
                // The CLI may still report the previous browser as online during reload.
                await expect.poll(() => deliveryHistory(profile).slice(after), {
                    timeout: 90_000, message: 'Waiting for the unlocked browser to reconnect with Mesh closed'
                }).toContain('peer.online');
            }
            const history = deliveryHistory(profile);
            const start = history.lastIndexOf('discovery.started');
            expect(start).toBeGreaterThanOrEqual(after ?? 0);
            expect(history).not.toContain('webrtc.relay');
            const expected = ['discovery.started', 'webrtc.direct', 'peer.online'];
            if (catalog === 'restored') expected.push('snapshot.unchanged', 'snapshot.confirmed');
            await expect.poll(() => deliveryHistory(profile).slice(start), { timeout: 10_000 }).toEqual(expected);
            return start + expected.length;
        },
        async expectDeliverySince(offset: number) {
            // A fresh discovery, disconnect or replacement connection would also appear here.
            await expect.poll(() => deliveryHistory(profile).slice(offset), { timeout: 10_000 })
                .toEqual(['snapshot.saved', 'snapshot.confirmed']);
        },
        checkBackup(revisions = 1, vaults = 1) {
            const count = revisions === 1 ? '1 revision' : revisions + ' revisions';
            const sources = vaults === 1 ? '1 vault' : vaults + ' vaults';
            const status = /^Stored: (\d+ vaults?), (\d+ revisions?), ([1-9]\d*) ciphertext bytes\.$/.exec(run('status', store));
            if (!status || status[1] !== sources || status[2] !== count ||
                run('check', store) !== `Verified ${revisions} signed revisions and ${status[3]} ciphertext bytes.`) {
                throw Error('Unexpected number of verified encrypted backups');
            }
        }
    };
}

const test = base.extend<{ cli: ReturnType<typeof nodeFixture> }>({
    // A fixture has its own teardown window even if the test times out during discovery.
    cli: async ({}, use) => {
        const executable = process.env.KEEWEBX_HEADLESS_EXECUTABLE;
        if (!executable || !isAbsolute(executable)) throw Error('Set KEEWEBX_HEADLESS_EXECUTABLE to an absolute path');
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'cli-pair-'));
        try {
            const cli = nodeFixture(executable, root);
            try { await use(cli); }
            finally { await cli.stop(); }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test.beforeEach(async ({ page }) => {
    await page.goto('/next.html');
    await page.locator('#create-vault').click();
    await page.getByLabel('Vault name', { exact: true }).fill(vaultName);
    await page.getByLabel('Master password', { exact: true }).fill(password);
    await page.getByLabel('Confirm password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Create vault', exact: true }).click();
    await expect(page.locator('#sync-state')).toHaveText('Up to date', { timeout: 30_000 });
    const enabled = await openSyncPanel(page, 'Settings');
    await enabled.check();
    const self = page.locator('.device-sync__self');
    await self.getByRole('button', { name: 'Rename this device', exact: true }).click();
    await self.getByLabel('This device name', { exact: true }).fill(browserName);
    await self.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(self.locator('strong')).toHaveText(browserName);
    await selectMeshTab(page, 'Devices');
});

function meshPanel(page: Page, cli: ReturnType<typeof nodeFixture>) {
    const panel = page.locator('.device-sync__setup');
    const comparison = panel.locator('.device-sync__code');
    const devices = page.getByRole('region', { name: 'Mesh members' });
    const member = devices.locator('.device-sync__member-name strong');
    const status = devices.locator('.device-sync__member [data-presence]');
    const meshBackup = page.locator('.device-sync__vault .vault-headless');
    const panelStatus = vaultReceipts(page);
    const homeBackup = panelStatus.locator('.vault-headless');
    const backupOnly = page.getByRole('checkbox', { name: `Back up ${vaultName} only`, exact: true });
    async function confirmed(backup: Locator, name = deviceName) {
        await expect(backup).toBeVisible({ timeout: 30_000 });
        await expect(backup).toContainText(name);
        await expect(backup).toHaveAttribute('data-presence', 'online', { timeout: 30_000 });
        await expect(backup).toHaveAttribute('data-backup', 'confirmed', { timeout: 30_000 });
        await expect(backup).toContainText('Backup confirmed for this version');
        await expect(page.getByText('Waiting for the other device')).toHaveCount(0);
    }
    async function confirmedAtHome() {
        await expect(vaultSummary(page)).toHaveAttribute('title', 'Mesh · Backups 1 of 1', { timeout: 30_000 });
        await expect(page.locator('.side :is(.vault-headless, .vault-share, .vault-p2p)')).toHaveCount(0);
        if (!await panelStatus.isVisible()) await openVaultReceipts(page);
        await confirmed(homeBackup);
        await expect(homeBackup.locator('.vault-receipts__presence')).toHaveText('Online');
        await expect(panelStatus.locator('.vault-device-row strong')).toHaveText([deviceName]);
    }
    async function online(node: ReturnType<typeof startNode>) {
        await expandMembers(page);
        await Promise.all([node.online(), expect(status).toHaveText('Online', { timeout: 90_000 })]);
        await expect(devices.getByText('1 of 1 online', { exact: true })).toBeVisible();
    }
    async function expectLockedProfile() {
        const mesh = page.locator('.device-sync');
        await expect(member).toHaveText([localAlias]);
        await expect(mesh).not.toContainText(vaultName);
        await expect(mesh.locator('.device-sync__vault, .vault-sharing')).toHaveCount(0);
    }
    async function approveReplacement() {
        const replace = panel.getByRole('button', { name: 'Replace connection', exact: true });
        await replace.waitFor({ timeout: 45_000 });
        await expectLockedProfile();
        await expect(member).toHaveCount(1);
        await expect(page.locator('.device-sync__added')).toHaveCount(0);
        // The CLI has confirmed the code, but neither side may commit before consent.
        cli.checkDevices(0);
        await replace.click();
    }
    function setHidden(hidden: boolean) {
        return page.evaluate(value => {
            if (value) Object.defineProperty(document, 'hidden', { value: true, configurable: true });
            else Reflect.deleteProperty(document, 'hidden');
            document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);
    }
    async function pair(mode: 'new' | 'switch-apps' | 'replace') {
        if (mode !== 'replace') {
            await page.getByRole('button', { name: 'Create network', exact: true }).click();
        }
        const { setup, add, picker, show, scan } = meshSetup(page);
        await add.click();
        await expect(show).toBeEnabled();
        await expect(scan).toBeEnabled();
        await expect(setup.getByRole('button', { name: /Headless/ })).toHaveCount(0);
        const node = cli.start();
        await node.invitation(cli.invitationFile);
        await picker.setInputFiles(cli.invitationFile);
        const code = await comparison.innerText({ timeout: 90_000 });
        await expect(setup.getByText('Headless backup node', { exact: true })).toBeVisible();
        await node.compare(code);
        const confirm = meshSetup(page).confirm;
        await expect(confirm).toBeEnabled();
        if (mode === 'switch-apps') {
            // The terminal can accept while the app is hidden. Returning still needs
            // the same code and explicit browser approval before either side saves.
            await setHidden(true);
            try {
                await node.confirm();
                if (await comparison.innerText() !== code) throw Error('The comparison changed while hidden');
                await expect(member).toHaveCount(0);
                cli.checkDevices(0);
            } finally { await setHidden(false); }
            if (await comparison.innerText() !== code) throw Error('The comparison changed on return');
            await confirm.click();
        } else if (mode === 'replace') {
            // The local replacement decision precedes the browser's signed consent.
            await node.confirm();
            await confirm.click();
            await approveReplacement();
        } else {
            await confirm.click();
            await expect(setup.getByText('Waiting for the other device to confirm…')).toBeVisible();
            await expect(member).toHaveCount(0);
            cli.checkDevices(0);
            await node.confirm();
        }
        await Promise.all([node.paired(), member.waitFor({ timeout: 45_000 })]);
        // The owner can invite another device once the final receipt arrives.
        await expect(comparison).toHaveCount(0, { timeout: 15_000 });
        await expect(add).toBeVisible();
        await expect(add).toBeEnabled();
        await expect(member).toHaveText([mode === 'replace' ? localAlias : deviceName]);
        await online(node);
        cli.checkDevices(1);
        return node;
    }
    return { devices, member, status, meshBackup, homeBackup, backupOnly, confirmed, confirmedAtHome,
        online, pair, setHidden, expectLockedProfile };
}

test('start pairs once and stays online, restart reuses the pairing and unpair keeps the backup', async ({ page, cli }) => {
    const { devices, member, status, meshBackup, homeBackup, backupOnly, confirmed, confirmedAtHome, online, pair, setHidden } =
        meshPanel(page, cli);
    // The same start process must pair, stay alive and accept the browser's first catalog.
    const first = await pair('new');
    cli.checkEmpty();
    const kind = devices.getByText('Headless node', { exact: true });
    await expect(kind).toBeVisible();
    await expandDeviceOptions(page, deviceName);
    await expect(devices.getByRole('combobox')).toHaveCount(0);
    await expect(devices.getByText('v' + headlessVersion, { exact: true })).toBeVisible();
    await expect(devices.locator('.vault-sharing, .vault-offers')).toHaveCount(0);

    const beforeReload = await cli.directSession('empty');
    await page.reload();
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(page.locator('.vault')).toBeAttached({ timeout: 30_000 });
    // Reconnect without a grant or a mounted Mesh panel. Opening it and sharing
    // the first vault must reuse this same session.
    const beforeBackup = await cli.directSession('empty', beforeReload);
    await expect(page.locator('.device-sync')).toHaveCount(0);
    await expect(homeBackup).toHaveCount(0);
    cli.checkEmpty();
    await openSyncPanel(page, 'Settings');
    await expect(page.locator('.device-sync__self strong')).toHaveText(browserName);
    await online(first);
    await member.waitFor({ timeout: 15_000 });
    await expect(member).toHaveText(deviceName);
    await expect(kind).toBeVisible();
    await expect(devices.getByText('v' + headlessVersion, { exact: true })).toBeVisible();
    await expandVaultDetails(page, vaultName);
    await expect(page.getByRole('group', { name: 'Storage destinations' })).toHaveCount(0);
    const controls = page.locator('.device-sync__vault .vault-sharing');
    await expect(controls.getByRole('checkbox')).toHaveCount(1);
    await expect(controls.getByRole('combobox')).toHaveCount(0);
    await expect(controls.getByText(/^Backup only/)).toBeVisible();
    await expect(backupOnly).toHaveAccessibleDescription(
        `Encrypted backup from this device to ${deviceName} only. Other members can’t download it.`);
    await expect(backupOnly).toBeVisible();
    await expect(backupOnly).not.toBeChecked();
    await expect(meshBackup).toHaveCount(0);
    cli.checkEmpty();
    await backupOnly.click();
    await expect(backupOnly).toBeChecked();
    await first.snapshot('saved');
    await confirmed(meshBackup);
    await online(first);
    const checkInitialExport = await cli.verifyExport();
    await cli.expectDeliverySince(beforeBackup);
    await cli.stop();
    cli.checkBackup();
    // Read the state and its label together, even if discovery retries between polls.
    await expect(async () => {
        const current = await status.evaluate(el => [el.getAttribute('data-presence'), el.textContent?.trim()]);
        expect([
            ['disconnected', 'Not connected'],
            ['discovering', 'Discovering…'],
            ['connecting', 'Connecting…'],
            ['failed', 'Connection failed']
        ]).toContainEqual(current);
    }).toPass({ timeout: 45_000 });
    await expect(devices.getByText('0 of 1 online', { exact: true })).toBeVisible();

    // Reopen the saved vault in a phone-sized Home Screen session without visiting Mesh.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    await page.reload();
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    // Once Mesh is enabled the browser reports local persistence separately from peer status.
    const localSave = page.locator('#sync-state');
    await expect(localSave).toHaveText('Saved in browser', { timeout: 30_000 });
    await expect(devices).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-standalone', '');
    await expect(page.getByRole('button', { name: 'Browse vault', exact: true })).toBeVisible();
    // Keep the pending row mounted through a brief app switch and the live
    // handshake. Reopening the dialog could hide a stale Connecting label.
    await openVaultReceipts(page);
    await expect(homeBackup).toHaveAttribute('data-presence', unavailablePeer);
    await setHidden(true);
    await setHidden(false);
    const invitationStamp = () => statSync(cli.invitationFile, { throwIfNoEntry: false })?.ctimeMs;
    const before = invitationStamp();
    const second = cli.start();
    await second.online();
    await second.snapshot('unchanged');
    await expect(homeBackup).toBeVisible();
    await confirmedAtHome();
    checkInitialExport();
    cli.checkBackup();

    if (process.env.KEEWEBX_TEST_SUSPEND === '1') {
        await second.suspend(async () => {
            const started = Date.now();
            // One browser heartbeat interval (25s), a missing reply (12s) and 8s scheduling slack.
            await expect(homeBackup).toHaveAttribute('data-presence', unavailablePeer, { timeout: 45_000 });
            console.log('Detected suspended peer in ms', Date.now() - started);
            await expect(homeBackup).toHaveAttribute('data-backup', 'confirmed');
            // Keep the process paused beyond the node's 45-second sleep threshold.
            await page.waitForTimeout(Math.max(0, 50_000 - (Date.now() - started)));
            await expect(homeBackup).toHaveAttribute('data-presence', unavailablePeer);
            await expect(homeBackup).toHaveAttribute('data-backup', 'confirmed');
        });
        await confirmedAtHome();
        checkInitialExport();
        cli.checkBackup();
    }
    // Editing and saving with the settings panel closed must deliver exactly one new revision.
    await closeVaultReceipts(page);
    const beforeEdit = await cli.directSession('restored');
    await page.getByRole('button', { name: 'New entry', exact: true }).click();
    const editor = page.locator('.entry-editor');
    const title = 'Saved with Mesh closed';
    await editor.getByLabel('Title', { exact: true }).fill(title);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.locator('.entry-row').filter({ hasText: title })).toBeVisible();
    await expect(localSave).toHaveText('Saved in browser', { timeout: 30_000 });
    await second.snapshot('saved');
    await expect(devices).toHaveCount(0);
    await confirmedAtHome();
    const checkEditedExport = await cli.verifyExport(title);
    await closeVaultReceipts(page);
    await cli.expectDeliverySince(beforeEdit);
    cli.checkBackup(2);

    await openSyncPanel(page, 'Devices');
    await online(second);
    await expect(kind).toBeVisible();
    await expect(member).toHaveText(deviceName);
    await expandVaultDetails(page, vaultName);
    await confirmed(meshBackup);
    await expect(backupOnly).toBeVisible();
    await expect(backupOnly).toBeChecked();
    expect(invitationStamp()).toBe(before);
    cli.checkDevices(1);
    cli.checkBackup(2);
    cli.unpair();
    await second.expectStopped();
    await cli.stop();
    cli.checkDevices(0);
    cli.checkBackup(2);
    checkEditedExport();
});

test('a one-sided unpair can be repaired from the locked start screen without restoring old sharing', async ({ page, cli }) => {
    const { pair, online, devices, member, backupOnly, meshBackup, confirmed, expectLockedProfile } =
        meshPanel(page, cli);
    const first = await pair('switch-apps');
    await expandDeviceOptions(page, deviceName);
    await devices.getByRole('button', { name: 'Rename ' + deviceName, exact: true }).click();
    await devices.getByLabel('Device name', { exact: true }).fill(localAlias);
    await devices.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(member).toHaveText([localAlias]);
    await expandVaultDetails(page, vaultName);
    await expect(backupOnly).toBeVisible();
    await expect(backupOnly).not.toBeChecked();
    await backupOnly.click();
    await expect(backupOnly).toBeChecked();
    await first.snapshot('saved');
    await confirmed(meshBackup, localAlias);
    await cli.stop();
    cli.unpair();
    cli.checkDevices(0);
    cli.checkBackup();

    // The disposable node issues a fresh invitation at an exclusively created path.
    // Keep both its identity and the browser's previous pairing intact.
    rmSync(cli.invitationFile);
    await page.reload();
    await page.getByRole('button', { name: 'Set up Mesh', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unlock a saved vault' })).toHaveCount(0);
    await expandMembers(page);
    await expectLockedProfile();
    const second = await pair('replace');
    await expectLockedProfile();
    await expandDeviceOptions(page, localAlias);
    await expect(devices.getByRole('button', { name: 'Remove device' })).toHaveCount(1);
    const beforeReload = await cli.directSession('empty');

    await page.reload();
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await cli.directSession('empty', beforeReload);
    await openSyncPanel(page, 'Devices');
    await online(second);
    await expect(member).toHaveText([localAlias]);
    await expandVaultDetails(page, vaultName);
    await expect(backupOnly).toBeVisible();
    await expect(backupOnly).not.toBeChecked();
    await expect(meshBackup).toHaveCount(0);
    cli.checkDevices(1);
    cli.checkBackup();

    // Re-authorizing the same file starts a new backup history under the
    // replacement pairing. Verify both copies, including the retained one.
    await backupOnly.click();
    await second.snapshot('saved');
    await confirmed(meshBackup, localAlias);
    cli.checkBackup(2, 2);
});

test('offline Headless receives owner removal on restart and keeps the backup without reconnecting', async ({ page, cli }) => {
    const { pair, devices, member, backupOnly, meshBackup, confirmed } = meshPanel(page, cli);
    const first = await pair('new');
    await expandVaultDetails(page, vaultName);
    await backupOnly.click();
    await expect(backupOnly).toBeChecked();
    await first.snapshot('saved');
    await confirmed(meshBackup);
    await cli.stop();
    cli.checkBackup();
    await expandDeviceOptions(page, deviceName);
    await expect(devices.getByText('0 of 1 online', { exact: true })).toBeVisible({ timeout: 45_000 });

    page.once('dialog', dialog => dialog.accept());
    await devices.getByRole('button', { name: 'Remove device', exact: true }).click();
    await expect(member).toHaveCount(0);
    await expandVaultDetails(page, vaultName);
    await expect(meshBackup).toHaveCount(0);
    cli.checkDevices(1);

    // The owner's notice needs a direct channel. The retired node must never
    // open a backup session, even if discovery retries before delivery.
    const received = await cli.restartAfterRemoval(90_000);
    const stopped = ['node.started', 'membership.removed', 'node.stopped'];
    expect(received).toContain('webrtc.direct');
    expect(received.filter(event => !['discovery.started', 'membership.notice_retry', 'webrtc.direct'].includes(event)))
        .toEqual(stopped);
    cli.checkBackup();

    // With the owner gone, the local removal record must stop this same
    // profile before any discovery, pairing or backup activity.
    await page.close();
    expect(await cli.restartAfterRemoval(15_000)).toEqual(stopped);
    cli.checkBackup();
});
