import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';
import uiPackage from '../../core/ui/package.json';
import meshPackage from '../../extensions/keewebx-mesh/package.json';
import {
    activateVaultUtility, backFromSyncPanel, closeVaultReceipts, confirmMeshPair, expandDeviceOptions, expandMembers, expandVaultDetails,
    expectMemberInvite, meshSetup, openMeshFromExtensions, openVaultReceipts, selectMeshTab, vaultSummary
} from './vault-utilities';
import { pickVault, vaultChoices, vaultPicker } from './vault-picker';
import { startLoopbackTurn, observeTestPaths, expectTestPath } from './loopback-turn';
import { relay } from './loopback-relay';
import { startLoopbackStun } from './loopback-stun';
import { mockLinkPicker } from './local-file-picker';
import { tapVisibleCenter, visibleCenter } from './touch-target';

declare global {
    interface Window { syncIceCounts: number[] }
}

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).filter({ visible: true });
const row = (p: Page, title: string) => p.locator('.entry-row').filter({ hasText: title });
const checkbox = (p: Page, vault: string) =>
    p.getByRole('checkbox', { name: new RegExp('^Sync ' + vault + ' with '), includeHidden: true });
const password = 'test-only';
async function vault(name: string) {
    kdbx.CryptoEngine.setArgon2Impl(argon2);
    const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), name);
    for (const title of ['Maps', 'Transit']) {
        db.createEntry(db.getDefaultGroup()).fields.set('Title', name + ' ' + title);
    }
    return { name: name + '.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save()) };
}
async function visitApp(page: Page) {
    if (!test.info().project.metadata.localHtml) {
        await page.goto('/next.html');
        return;
    }
    await page.goto(pathToFileURL(resolve(__dirname, '../../dist/next.html')).href);
    expect(new URL(page.url()).protocol).toBe('file:');
    await expect(page.locator('html')).toHaveAttribute('data-local-html', 'true');
}
async function open(page: Page, file: Awaited<ReturnType<typeof vault>>) {
    await page.locator('#open-file-input').setInputFiles(file);
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    await expect(row(page, file.name.split('.')[0] + ' Maps')).toBeVisible();
}
async function edit(p: Page, before: string, after: string, mobile = false, passwordEdit?: string) {
    await row(p, before).click();
    await button(p, 'Edit').click();
    const editor = p.locator('.entry-editor');
    await editor.getByLabel('Title', { exact: true }).fill(after);
    if (passwordEdit) await editor.getByLabel('Password', { exact: true }).fill(passwordEdit);
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    if (mobile) await button(p, 'Back').click();
    await expect(row(p, after)).toBeVisible();
    await expect(p.locator('#sync-state')).toHaveText(/Saved in browser|Up to date/);
}

async function renameSelf(page: Page, name: string) {
    await selectMeshTab(page, 'Settings');
    const self = page.locator('.device-sync__self');
    await button(page, 'Rename this device').click();
    await expect(self.getByText('Other devices can see this name.')).toBeVisible();
    await self.getByLabel('This device name', { exact: true }).fill(name);
    await self.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect(self.locator('strong')).toBeVisible();
}

const vaultPanel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const shareAll = (page: Page, vault = 'Travel') =>
    vaultPanel(page, vault).locator('.vault-sharing').getByRole('checkbox', { name: 'Share ' + vault + ' with all members', exact: true });
const historyWarning = /Includes version history, which may contain old passwords and deleted items\./;

async function linkCopies(page: Page, vault = 'Travel') {
    const panel = (await expandVaultDetails(page, vault)).locator('details.vault-links');
    const summary = panel.locator(':scope > summary');
    await expect(summary).toHaveText('Link existing copies');
    if (!await panel.evaluate((el: HTMLDetailsElement) => el.open)) await summary.click();
    await expect(panel).toHaveJSProperty('open', true);
    return panel;
}

async function expectBrowserReceipts(page: Page, names: string[], message: string, vault = 'Travel', timeout = 30_000) {
    const panel = await expandVaultDetails(page, vault);
    const rows = panel.locator('.vault-device-row:not(.vault-headless)');
    await expect(rows).toHaveCount(names.length);
    for (const name of names) {
        const receipt = rows.filter({ has: page.getByText(name, { exact: true }) });
        await expect(receipt.locator('strong')).toBeVisible();
        await expect(receipt).toHaveAttribute('data-presence', 'online', { timeout: 30000 });
        await expect(receipt.getByText(message, { exact: true })).toBeVisible({ timeout });
    }
    return panel;
}

async function expectSharingDirection(page: Page, direction: 'Shared' | 'Received') {
    const panel = await openVaultReceipts(page);
    await expect(panel.locator('.vault-share')).toHaveText(direction);
    await closeVaultReceipts(page);
}

async function expectStopped(page: Page, timeout = 30000) {
    await expandVaultDetails(page, 'Travel');
    const stopped = vaultPanel(page, 'Travel').getByText('Sync stopped on the other device', { exact: true });
    await expect(stopped).toBeAttached({ timeout });
    await linkCopies(page);
    await expect(stopped).toBeVisible();
}

async function configure(p: Page, name: string, fresh = false, stun = '') {
    if (fresh) await button(p, 'Set up Mesh').click();
    else await openMeshFromExtensions(p);
    await selectMeshTab(p, 'Settings');
    await p.getByText('Advanced settings', { exact: true }).click();
    await p.getByLabel('Device discovery relays (wss://)').fill('wss://relay.example.test');
    await p.getByLabel('STUN servers (stun:)').fill(stun);
    await button(p, 'Save connection settings').click();
    await p.getByLabel('Enable device sync').check();
    if (!name) {
        await p.getByText('Advanced settings', { exact: true }).click();
        return;
    }
    await renameSelf(p, name);
    await expect(p.locator('.device-sync__self strong')).toHaveText(name);
}

async function createNetwork(owner: Page) {
    await selectMeshTab(owner, 'Devices');
    const { join, add, show, scan, picker } = meshSetup(owner);
    await expect(join).toBeVisible();
    await expect(add.or(show).or(scan)).toHaveCount(0);
    await expect(picker).toHaveCount(0);
    await button(owner, 'Create network').click();
    await expect(add).toBeVisible();
    await expect(join.or(show).or(scan)).toHaveCount(0);
}

async function openFirstDeviceOptions(page: Page) {
    await expandMembers(page);
    const options = page.getByRole('button', { name: /^Device options for / }).first();
    if (await options.getAttribute('aria-expanded') === 'false') await options.click();
    await expect(options).toHaveAttribute('aria-expanded', 'true');
}

async function expectMemberControls(page: Page) {
    await expect(page.getByRole('tab', { name: 'Settings', exact: true })).toBeEnabled({ timeout: 15000 });
    await selectMeshTab(page, 'Settings');
    await expect(button(page, 'Leave network')).toBeVisible({ timeout: 15000 });
    await openFirstDeviceOptions(page);
    await expectMemberInvite(page);
    await expect(page.getByRole('button', { name: /^Remove device/, includeHidden: true })).toHaveCount(0);
}

async function expectMembers(page: Page, names: string[]) {
    await expandMembers(page);
    const labels = page.locator('.device-sync__member-name strong');
    await expect(labels).toHaveCount(names.length, { timeout: 35000 });
    await expect.poll(async () => (await labels.allTextContents()).sort(), { timeout: 30000 }).toEqual([...names].sort());
}

async function expectThreeConnected(pages: Page[], names: string[], timeout = 35_000) {
    await Promise.all(pages.map(async (page, index) => {
        await expectMembers(page, names.filter((_, other) => index !== other));
        await expect(page.getByText('2 of 2 online', { exact: true })).toBeVisible({ timeout });
    }));
}

async function pair(a: Page, b: Page, beforeConfirm?: () => Promise<void>) {
    await createNetwork(a);
    await inviteMember(a, b, { beforeConfirm });
}

async function inviteMember(a: Page, b: Page, { beforeConfirm, viaFile }: {
    beforeConfirm?: () => Promise<void>; viaFile?: boolean;
} = {}) {
    await selectMeshTab(b, 'Devices');
    await meshSetup(b).join.click();
    await meshSetup(a).invite();
    const picker = meshSetup(b).picker;
    if (viaFile) {
        const download = a.waitForEvent('download');
        await button(a, 'Download invitation').click();
        await picker.setInputFiles(await (await download).path());
    } else {
        const image = await a.locator('.device-sync img').screenshot();
        await picker.setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer: image });
    }
    await approvePair(a, b, beforeConfirm);
}

// The Firefox/WebKit fixture uses direct ICE with a local STUN server. Allow
// discovery (12s), direct negotiation (25s), the single bundled ICE retry
// (45s) and the authenticated handshake (15s). Stop on a terminal error.
const comparisonMs = 20_000;
const crossBrowserComparisonMs = 100_000;
const crossBrowserExtraMs = crossBrowserComparisonMs - comparisonMs;

async function approvePair(a: Page, b: Page, beforeConfirm?: () => Promise<void>) {
    const engine = (page: Page) => page.context().browser()?.browserType().name();
    const timeout = engine(a) === engine(b) ? comparisonMs : crossBrowserComparisonMs;
    await test.step('Wait for both comparison codes and verify they match', async () => {
        const codes = await Promise.all([a, b].map(async (page, index) => {
            const code = page.locator('.device-sync__code');
            const error = page.locator('.device-sync__setup').getByRole('alert');
            const side = index ? 'Joining device' : 'Inviting device';
            await expect(code.or(error), side + ' must reach comparison or report a failure').toBeVisible({ timeout });
            if (await error.isVisible()) throw Error(side + ' failed to pair. ' + (await error.innerText()));
            await expect(meshSetup(page).setup.getByText('Mesh member', { exact: true })).toBeVisible();
            return code.innerText();
        }));
        // Never put either code in a failed equality assertion.
        expect(codes[0] === codes[1] && /^[A-F0-9]{5} [A-F0-9]{5}$/.test(codes[0]), 'Matching comparison codes').toBe(true);
    });
    await expect(b.getByText('Compare the codes and confirm on both devices.')).toBeVisible();
    await expect(b.locator('.device-sync__peer')).toHaveCount(0);
    await expect(button(b, 'Remove device')).toHaveCount(0);
    await beforeConfirm?.();
    await confirmMeshPair(a, b);
    // Both profiles should show the newly paired device without another click.
    await Promise.all([a, b].map(page => expect(page.locator('.device-sync__devices')
        .getByRole('button', { name: 'Mesh members', exact: true })).toHaveAttribute('aria-expanded', 'true', { timeout: 15000 })));
    await expect(b.locator('.device-sync__peer').first()).toBeVisible({ timeout: 15000 });
    await expectMemberControls(b);
    await openFirstDeviceOptions(a);
    await expect(button(a, 'Remove device').first()).toBeVisible();
}

test('this device keeps its name across reload and can reset it on a narrow screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await visitApp(page);
    await button(page, 'Set up Mesh').click();
    await page.getByLabel('Enable device sync').check();
    await selectMeshTab(page, 'Settings');
    const self = page.locator('.device-sync__self');
    const name = self.locator('strong');
    await expect(name).toHaveText('Desktop browser');
    const label = 'Workstation'.repeat(4);
    await renameSelf(page, '  ' + label + '  ');
    await expect(name).toHaveText(label);
    await page.reload();
    await button(page, 'Set up Mesh').click();
    await selectMeshTab(page, 'Settings');
    await expect(name).toHaveText(label);
    expect(await self.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await renameSelf(page, '   ');
    await expect(name).toHaveText('Desktop browser');
});

test('a paired device updates its name live while a local alias takes priority', async ({ browser, baseURL }) => {
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [laptop, phone] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await open(page, await vault('Travel'));
            await configure(page, i ? 'Phone' : 'Laptop');
            return page;
        }));
        await pair(laptop, phone);
        const peer = laptop.locator('.device-sync__member-name strong');
        await expect(peer).toHaveText('Phone');
        await expect(phone.locator('.device-sync__member-name strong')).toHaveText('Laptop');
        await expect(laptop.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 20000 });
        await renameSelf(phone, 'Travel phone');
        await expect(peer).toHaveText('Travel phone');
        await selectMeshTab(laptop, 'Vaults');
        await expect(shareAll(laptop)).not.toBeChecked();

        const alias = laptop.getByLabel('Device name', { exact: true });
        await expandDeviceOptions(laptop, 'Travel phone');
        await button(laptop, 'Rename Travel phone').click();
        await alias.fill('My phone');
        await button(laptop, 'Save name').click();
        await expect(peer).toHaveText('My phone');
        await renameSelf(phone, 'Work phone');
        const reported = laptop.locator('.mesh-reported-name');
        await expect(reported).toHaveText('Reported name · Work phone');
        await expect(peer).toHaveText('My phone');
        await button(laptop, 'Rename My phone').click();
        await expect(alias).toHaveAttribute('placeholder', 'Work phone');
        await expect(alias).toHaveValue('My phone');
        await alias.fill('');
        await button(laptop, 'Save name').click();
        await expect(peer).toHaveText('Work phone');
        await expect(reported).toHaveCount(0);
        await selectMeshTab(laptop, 'Vaults');
        await expect(shareAll(laptop)).not.toBeChecked();

        // The owner publishes the roster after pairing. Reopen settings on both
        // sides once the name exchange has completed and compare the saved versions.
        const [ownerVersion, memberVersion] = await Promise.all([laptop, phone].map(async page => {
            await backFromSyncPanel(page);
            await openMeshFromExtensions(page);
            const members = page.getByRole('region', { name: 'Mesh members', exact: true });
            const toggle = members.getByRole('button', { name: 'Mesh members', exact: true });
            await expect(toggle).toHaveAttribute('aria-expanded', 'true');
            await toggle.click();
            await expect(toggle).toHaveAttribute('aria-expanded', 'false');
            await expect(members.getByText('1 of 1 online', { exact: true })).toBeVisible();
            await expandMembers(page);
            await expect(members.locator('.mesh-device-version')).toHaveText('v' + uiPackage.version, { timeout: 20000 });
            await expect(members.locator('.mesh-extension-version')).toHaveText('v' + meshPackage.version);
            const version = members.getByText(/^Member list version · [1-9]\d*$/);
            await expect(version).toBeVisible();
            return version.innerText();
        }));
        expect(memberVersion).toBe(ownerVersion);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

async function observePresence(page: Page) {
    return page.evaluateHandle(() => {
        const channels = new Set<RTCDataChannel>();
        const native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends native {
            constructor(config?: RTCConfiguration) {
                super(config);
                this.addEventListener('datachannel', event => channels.add(event.channel));
            }
            override createDataChannel(label: string, options?: RTCDataChannelInit) {
                const channel = super.createDataChannel(label, options);
                channels.add(channel);
                return channel;
            }
        };
        const open = () => [...channels].filter(channel => channel.readyState === 'open');
        return {
            count: () => open().length,
            watch() {
                const [channel] = open();
                const encoder = new TextEncoder();
                const ping = encoder.encode('@_ping\0'), reply = encoder.encode('@_response\0');
                let requests = 0, replies = 0, first = 0, spanMs = 0;
                channel.addEventListener('message', ({ data }) => {
                    // Trystero 0.27 puts the action name at offset 2. Compare
                    // only the fixed control tags, never the metadata or body.
                    if (!(data instanceof ArrayBuffer) || data.byteLength < 2 + reply.length) return;
                    const tag = new Uint8Array(data, 2, reply.length);
                    if (ping.every((byte, i) => tag[i] === byte)) {
                        requests++;
                        if (requests === 1) first = performance.now();
                        if (requests === 2) spanMs = Math.round(performance.now() - first);
                    } else if (reply.every((byte, i) => tag[i] === byte)) replies++;
                });
                return () => ({
                    original: channel.readyState === 'open' && open().length === 1,
                    exchanges: Math.min(requests, replies), spanMs
                });
            }
        };
    });
}

test('paired browsers keep exchanging heartbeats outside Mesh without sharing a vault', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    const members = (page: Page) => page.getByRole('region', { name: 'Mesh members' });
    const lastSeen = (page: Page) => members(page).locator('time');
    const contactTime = (page: Page) => lastSeen(page).evaluate((time: HTMLTimeElement) => time.dateTime);
    async function openOverview(page: Page) {
        await backFromSyncPanel(page);
        await activateVaultUtility(page, 'Mesh');
        await expandDeviceOptions(page);
        await expect(lastSeen(page)).toBeVisible();
        return Date.parse(await contactTime(page));
    }
    try {
        const clients = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            const local = i ? 'Work' : 'Travel';
            await open(page, await vault(local));
            const channels = await observePresence(page);
            await configure(page, i ? 'Phone' : 'Laptop');
            const online = page.getByText('1 of 1 online', { exact: true });
            return { page, local, channels, online };
        }));
        await pair(clients[0].page, clients[1].page);
        await Promise.all(clients.map(async ({ channels, online }) => {
            await expect(online).toBeVisible({ timeout: 25000 });
            // The short-lived pairing channel must have finished leaving.
            await expect.poll(() => channels.evaluate(view => view.count())).toBe(1);
        }));
        const readyAt = await Promise.all(clients.map(async ({ page }) => {
            const at = await openOverview(page);
            await button(page, 'Back to vault').click();
            await expect(page.locator('.device-sync, .vault-share, .vault-p2p')).toHaveCount(0);
            return at;
        }));
        const probes = await Promise.all(clients.map(({ channels }) => channels.evaluateHandle(view => view.watch())));
        // Wait for two real 25-second browser cycles, with scheduling slack.
        await Promise.all(probes.map(async probe => {
            expect(await probe.evaluate(read => read().original)).toBe(true);
            await expect.poll(() => probe.evaluate(read => read().exchanges), {
                timeout: 65000, intervals: [1000]
            }).toBeGreaterThanOrEqual(2);
            const { original, spanMs } = await probe.evaluate(read => read());
            expect(original).toBe(true);
            expect(spanMs).toBeGreaterThanOrEqual(20000);
        }));
        await Promise.all(clients.map(async ({ page, local, online }, i) => {
            await openMeshFromExtensions(page);
            await expect(online).toBeVisible();
            await selectMeshTab(page, 'Vaults');
            await expect(page.locator('.device-sync__vault')).toHaveCount(1);
            await expect(vaultPanel(page, local)).toBeVisible();
            await expect(page.locator('.vault-offer')).toHaveCount(0);
            await expect(shareAll(page, local)).not.toBeChecked();
            expect(await probes[i].evaluate(read => read().original)).toBe(true);
            const acknowledged = await openOverview(page);
            expect(acknowledged - readyAt[i]).toBeGreaterThanOrEqual(20000);
        }));
        // A cached contact must survive a reload without an unlocked vault,
        // but it can never be evidence that the absent peer is online.
        const [laptop, phone] = clients;
        await phone.page.close();
        const page = laptop.page;
        await expect(members(page)).toContainText('0 of 1 online', { timeout: 40000 });
        const finalContact = await contactTime(page);
        await page.reload();
        await button(page, 'Mesh').click();
        await expect(members(page)).toContainText('Phone');
        await expect(members(page)).toContainText('0 of 1 online');
        await expect(lastSeen(page)).toHaveAttribute('datetime', finalContact);
        await expect(members(page).locator('[data-presence="online"]')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('old browser discovery upgrades once and a deliberate removal survives reload', async ({ page }) => {
    const old = ['wss://relay.damus.io', 'wss://nos.lol'];
    const stun = ['stun:stun.l.google.com:19302'];
    const server = relay();
    await server.install(page.context());
    await page.setViewportSize({ width: 320, height: 844 });
    await page.goto('/next.html');
    await page.evaluate(network => {
        localStorage.setItem('deviceSync.v1', JSON.stringify({ enabled: false, network }));
    }, { relays: old, stun });
    async function settings() {
        await page.reload();
        await button(page, 'Set up Mesh').click();
        await selectMeshTab(page, 'Settings');
        await page.getByText('Advanced settings', { exact: true }).click();
        await expect(page.getByLabel('Enable device sync')).not.toBeChecked();
        await expect(page.getByLabel('STUN servers (stun:)')).toHaveValue(stun[0]);
        return page.getByLabel('Device discovery relays (wss://)');
    }
    const relays = await settings();
    await expect(relays).toHaveValue([...old, 'wss://relay.primal.net'].join('\n'));
    await page.getByText('Network diagnostics', { exact: true }).click();
    await expect(page.locator('[data-relay-state="idle"]')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await relays.fill(old.join('\n'));
    await button(page, 'Save connection settings').click();
    await expect(await settings()).toHaveValue(old.join('\n'));
    expect(server.addresses.size).toBe(0);
});

test('enabling uses the displayed services and changing them releases the old relay', async ({ browser, baseURL }) => {
    const server = relay();
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        await server.install(context);
        const p = await context.newPage();
        await p.goto('/next.html');
        await open(p, await vault('Travel'));
        await openMeshFromExtensions(p);
        await selectMeshTab(p, 'Settings');
        await p.getByText('Advanced settings', { exact: true }).click();
        const relays = p.getByLabel('Device discovery relays (wss://)');
        const stun = p.getByLabel('STUN servers (stun:)');
        const toggle = p.getByLabel('Enable device sync');
        const save = button(p, 'Save connection settings');
        const panel = p.locator('.device-sync__network');
        const saved = panel.getByText('Connection settings saved', { exact: true });
        const initial = [await relays.inputValue(), await stun.inputValue()];
        await expect(toggle).not.toBeChecked();
        await expect(save).toBeDisabled();
        await expect(saved).toHaveCount(0);
        await relays.fill('wss://draft.example.test');
        await expect(save).toBeEnabled();
        await expect(save).toHaveClass(/\bpill--primary\b/);
        await expect(panel.getByText('Unsaved changes', { exact: true })).toBeVisible();
        await relays.fill(initial[0]);
        await expect(save).toBeDisabled();
        await expect(saved).toHaveCount(0);
        await p.getByText('Network diagnostics', { exact: true }).click();
        const report = p.locator('.device-sync__diagnostics');
        await expect(report).toContainText('No active connection');
        expect(server.addresses.size).toBe(0);
        await relays.fill('wss://custom.example.test/path');
        await stun.fill('');
        // No separate Save click before enabling. Pairing must never try the preset.
        await toggle.check();
        await createNetwork(p);
        await meshSetup(p).invite();
        await expect.poll(() => [...server.addresses]).toEqual(['wss://custom.example.test/path']);
        await expect(report).toContainText('Connected');
        await expect(report).not.toContainText('example.test');
        await expect(p.getByRole('tab', { name: 'Settings', exact: true })).toBeDisabled();
        await button(p, 'Cancel').click();
        await selectMeshTab(p, 'Settings');
        await relays.fill('wss://next.example.test');
        await expect(saved).toHaveCount(0);
        await save.click();
        await expect(save).toBeDisabled();
        await expect(saved).toBeInViewport({ ratio: 1 });
        await expect(save).toBeInViewport({ ratio: 1 });
        await expect.poll(() => server.clients.size).toBe(0);
        await selectMeshTab(p, 'Devices');
        await meshSetup(p).invite();
        await expect.poll(() => [...server.clients.keys()].map(ws => ws.url())).toEqual(['wss://next.example.test/']);
        await button(p, 'Cancel').click();
        await selectMeshTab(p, 'Settings');
        await relays.fill('ws://insecure.example.test');
        await expect(saved).toHaveCount(0);
        await save.click();
        await expect(panel.getByRole('alert')).toBeVisible();
        await expect(save).toBeEnabled();
        await expect(saved).toHaveCount(0);
        await toggle.uncheck();
        await expect.poll(() => server.clients.size).toBe(0);
        await expect(report).toContainText('Idle');
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect(p.locator('.device-sync [role=alert]')).toBeVisible();
        await button(p, 'Restore defaults').click();
        expect([await relays.inputValue(), await stun.inputValue()]).toEqual(initial);
        await save.click();
        await expect(toggle).not.toBeChecked();
        await toggle.check();
        await selectMeshTab(p, 'Devices');
        await meshSetup(p).invite();
        await expect.poll(() => [...server.clients.keys()].map(ws => ws.url()).sort())
            .toEqual(initial[0].split('\n').map(url => new URL(url).href).sort());
        await expect(toggle).toBeDisabled();
        await button(p, 'Cancel').click();
        await expect(toggle).toBeEnabled();
        await toggle.uncheck();
        await expect.poll(() => server.clients.size).toBe(0);
    } finally { await context.close(); }
});

// Playwright's storageState omits file: origins. Inspect this page's actual
// storage and return only booleans, keeping the stored data out of reports.
async function storedValues(page: Page, values: string[]) {
    return page.evaluate(async needles => {
        const data: unknown[] = [Object.entries(localStorage), Object.entries(sessionStorage)];
        function result<T>(req: IDBRequest<T>) {
            return new Promise<T>((resolve, reject) => {
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
        }
        for (const { name } of await indexedDB.databases()) {
            if (name === undefined) continue;
            const db = await result(indexedDB.open(name));
            try {
                for (const key of Array.from(db.objectStoreNames)) {
                    const store = db.transaction(key, 'readonly').objectStore(key);
                    data.push(name, key, await Promise.all([result(store.getAllKeys()), result(store.getAll())]));
                }
            } finally { db.close(); }
        }
        const json = JSON.stringify(data);
        return needles.map(value => json.includes(value));
    }, values);
}

for (const touch of [false, true]) {
    test('TURN privacy and encryption help with ' + (touch ? 'touch at 320px' : 'mouse and keyboard'), async ({ browser, baseURL }) => {
        const context = await browser.newContext({
            baseURL, hasTouch: touch, viewport: { width: touch ? 320 : 1280, height: 720 }, serviceWorkers: 'block'
        });
        try {
            const server = relay();
            await server.install(context);
            const p = await context.newPage();
            await visitApp(p);
            await configure(p, 'Phone', true);
            await selectMeshTab(p, 'Devices');
            await meshSetup(p).join.click();
            await expect(p.getByText(/Adding a device does not share any vaults/)).toBeVisible();
            await button(p, 'Cancel').click();
            await selectMeshTab(p, 'Settings');
            const group = p.getByRole('group', { name: 'Connection mode for this tab' });
            const custom = group.getByRole('radio', { name: 'Custom TURN' });
            await expect(group.getByRole('radio', { name: 'Direct only' })).toBeChecked();
            const suggestion = 'turns:turn.example.org:443?transport=tcp';
            await p.evaluate(address => {
                const tag = document.createElement('meta');
                tag.name = 'keewebx-turn-url';
                tag.content = address;
                document.head.append(tag);
            }, suggestion);
            const hosted = group.getByRole('radio', { name: 'KeeWebX Relay (Beta)', exact: true });
            await expect(hosted).toBeVisible();
            await expect(hosted).toBeDisabled();
            await expect(hosted).toHaveAccessibleDescription(/official KeeWebX sites .*stable and Beta.*installed web apps.*Custom TURN/);
            await custom.check();
            await expect(hosted).not.toBeChecked();
            await expect(custom).toBeChecked();
            await expect(group.getByLabel('TURN URL', { exact: true })).toHaveValue(suggestion);
            await expect(group.getByLabel('TURN username', { exact: true })).toHaveValue('');
            await expect(group.getByLabel('Temporary TURN password', { exact: true })).toHaveValue('');
            const help = button(p, 'About the two layers of encryption');
            const tooltip = group.getByRole('tooltip');
            const apply = button(p, 'Apply and allow TURN in this tab');
            const status = p.locator('.device-sync__turn-status');
            await expect(group.getByText(/IP addresses, connection times and traffic volume/)).toBeVisible();
            await expect(group.getByText(/bandwidth costs/)).toBeVisible();
            await expect(tooltip).toBeHidden();
            if (touch) await help.tap();
            else await help.hover();
            await expect(tooltip).toContainText('DTLS encryption');
            await expect(help).toHaveAttribute('aria-expanded', 'true');
            await expect(help).toHaveAccessibleDescription(/KDBX.*DTLS/);
            expect(await group.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
            const tip = await tooltip.boundingBox();
            const action = await apply.boundingBox();
            expect(tip!.y + tip!.height).toBeLessThan(action!.y);
            if (touch) {
                await group.getByText(/bandwidth costs/).tap();
                await expect(tooltip).toBeHidden();
                await help.tap();
                await expect(tooltip).toBeVisible();
                await help.tap();
            } else {
                await p.mouse.move(1, 1);
                await expect(tooltip).toBeHidden();
                // Simulate a second input at the first observable moment the
                // help is open, before the browser has painted another frame.
                const dismissed = await help.evaluate(element => new Promise<boolean>(resolve => {
                    const observer = new MutationObserver(() => {
                        if (element.getAttribute('aria-expanded') !== 'true') return;
                        observer.disconnect();
                        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
                        element.dispatchEvent(event);
                        resolve(event.defaultPrevented);
                    });
                    observer.observe(element, { attributes: true, attributeFilter: ['aria-expanded'] });
                    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                }));
                expect(dismissed).toBe(true);
                await expect(tooltip).toBeHidden();
                await group.getByRole('combobox').focus();
                await p.keyboard.press('Tab');
                await expect(help).toBeFocused();
                await expect(tooltip).toBeVisible();
                await p.keyboard.press('Escape');
                await expect(help).toBeFocused();
            }
            await expect(tooltip).toBeHidden();
            await expect(custom).toBeChecked();
            await expect(status).toHaveCount(0);
            await expect(group.getByRole('alert')).toHaveCount(0);
            expect(server.addresses.size).toBe(0);
        } finally { await context.close(); }
    });
}

test('TURN needs explicit consent, forgets drafts and returns to direct only on stop or expiry', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        await relay().install(context);
        const p = await context.newPage();
        await p.clock.install();
        await visitApp(p);
        await configure(p, 'Phone', true);
        const mode = p.getByRole('group', { name: 'Connection mode for this tab' });
        const direct = mode.getByRole('radio', { name: 'Direct only' });
        const status = p.locator('.device-sync__turn-status');
        const url = 'turns:127.0.0.1:443?transport=tcp';
        const credential = Buffer.from(Array.from({ length: 20 }, (_, i) => i)).toString('base64');
        await expect(direct).toBeChecked();
        // Applying a TURN grant must never use an old discovery service while
        // the user is editing its replacement.
        await p.getByLabel('Device discovery relays (wss://)').fill('wss://relay.example.test/next');
        await expect(mode).toHaveCount(0);
        await button(p, 'Save connection settings').click();
        await expect(direct).toBeChecked();
        for (const kind of ['self-hosted', 'third-party']) {
            const expiry = await p.evaluate(() => Math.floor(Date.now() / 1000) + 120);
            const username = expiry + ':turn-fixture';
            await mode.getByRole('radio', { name: 'Custom TURN' }).check();
            await mode.getByRole('combobox', { name: 'TURN provider', exact: true }).selectOption(kind);
            await expect(mode).toContainText(kind === 'self-hosted' ? 'bandwidth costs' : 'provider’s quota');
            await expect(mode).toContainText('Copied credentials');
            const fields = [['TURN URL', url], ['TURN username', username], ['Temporary TURN password', credential]] as const;
            for (const [label, value] of fields) {
                const input = mode.getByLabel(label, { exact: true });
                await expect(input).toHaveValue('');
                await input.fill(value);
            }
            await expect(status).toHaveCount(0);
            await expect(mode.getByText(/^Expires /)).toBeVisible();
            await button(p, 'Apply and allow TURN in this tab').click();
            await expect(status).toContainText('Custom TURN allowed until');
            await expect(status).toContainText('No active connection');
            await expect(status).not.toContainText('Using TURN');

            // Inspect storage while permission is live, before any cleanup can mask a write.
            const [discovery, ...stored] = await storedValues(p, [
                'wss://relay.example.test/next', ...fields.map(([, value]) => value)
            ]);
            expect(discovery, 'saved discovery settings missing').toBe(true);
            fields.forEach(([label], i) => expect(stored[i], label + ' persisted').toBe(false));
            await button(p, 'Change TURN settings').click();
            for (const [label] of fields) await expect(mode.getByLabel(label, { exact: true })).toHaveValue('');
            await mode.getByLabel('TURN URL', { exact: true }).fill('invalid');
            if (kind === 'self-hosted') {
                await button(p, 'Stop TURN').click();
            } else {
                await p.clock.fastForward(60_000);
                await expect(status).toBeVisible();
                await p.clock.fastForward(61_000);
            }
            await expect(status).toHaveCount(0);
            await expect(direct).toBeChecked();
            await expect(mode.getByLabel('TURN URL', { exact: true })).toHaveCount(0);
        }
    } finally { await context.close(); }
});

test('locking a vault revokes the tab’s TURN permission before unlocking again', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        await relay().install(context);
        const p = await context.newPage();
        await visitApp(p);
        await open(p, await vault('Travel'));
        await configure(p, 'Phone');
        const mode = p.getByRole('group', { name: 'Connection mode for this tab' });
        const status = p.locator('.device-sync__turn-status');
        await mode.getByRole('radio', { name: 'Custom TURN' }).check();
        await mode.getByLabel('TURN URL', { exact: true }).fill('turn:127.0.0.1:3478?transport=udp');
        await mode.getByLabel('TURN username', { exact: true }).fill(Math.floor(Date.now() / 1000 + 300) + ':test');
        await mode.getByLabel('Temporary TURN password', { exact: true }).fill(Buffer.from('synthetic-test-value').toString('base64'));
        await button(p, 'Apply and allow TURN in this tab').click();
        await expect(status).toBeVisible();
        await backFromSyncPanel(p);
        await activateVaultUtility(p, 'Lock');
        await p.locator('#password').fill(password);
        await p.locator('#unlock').click();
        await expect(row(p, 'Travel Maps')).toBeVisible();
        await openMeshFromExtensions(p);
        await selectMeshTab(p, 'Settings');
        await expect(p.getByLabel('Enable device sync')).toBeChecked();
        await expect(status).toHaveCount(0);
        await p.getByText('Advanced settings', { exact: true }).click();
        await expect(mode.getByRole('radio', { name: 'Direct only' })).toBeChecked();
    } finally { await context.close(); }
});

test('a relay outage before the scan keeps the original QR reachable on the first attempt', async ({ browser, baseURL }) => {
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [issuer, scanner] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await configure(page, i ? 'Phone' : 'Laptop', true);
            return page;
        }));
        await createNetwork(issuer);
        await selectMeshTab(scanner, 'Devices');
        // The first issuer socket fails before open. All subsequent connections
        // use the normal relay fixture and real browser WebRTC.
        await issuer.evaluate(() => {
            const Original = window.WebSocket;
            window.WebSocket = new Proxy(Original, {
                construct(_, [url]) {
                    window.WebSocket = Original;
                    const socket = { url, readyState: Original.CLOSED, close() {}, onclose: null as null | (() => void) };
                    setTimeout(() => socket.onclose?.(), 0);
                    return socket;
                }
            });
        });
        await meshSetup(issuer).invite();
        const image = await issuer.locator('.device-sync img').screenshot();
        await expect.poll(() => server.clients.size).toBe(1);
        await meshSetup(scanner).join.click();
        await meshSetup(scanner).picker
            .setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer: image });
        const code = (page: Page) => page.locator('.device-sync__code');
        await Promise.all([issuer, scanner].map(page => expect(code(page)).toBeVisible({ timeout: 12000 })));
        expect(await code(issuer).textContent()).toEqual(await code(scanner).textContent());
        await expect(button(scanner, 'Remove device')).toHaveCount(0);
        await confirmMeshPair(issuer, scanner);
        await expectMemberControls(scanner);
        await expectMembers(scanner, ['Laptop']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('a lost offer recovers with bundled ICE on the same invitation and still requires approval', async ({ browser, baseURL }) => {
    test.setTimeout(75000);
    let loseOffers = true, dropped = 0;
    const server = relay(content => {
        const { offer, candidate } = JSON.parse(content);
        if (offer && loseOffers) { dropped++; return true; }
        // Never deliver separate candidates, even on the second attempt.
        return !!candidate;
    });
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            if (i) await page.clock.install({ time: new Date(Date.now() + 1000) });
            await page.goto('/next.html');
            await configure(page, i ? 'Phone' : 'Laptop', true);
            return page;
        }));
        await createNetwork(a);
        await meshSetup(a).invite();
        const image = a.locator('.device-sync img');
        const photo = await image.screenshot();
        const original = await image.getAttribute('src');
        await selectMeshTab(b, 'Devices');
        await meshSetup(b).join.click();
        await meshSetup(b).picker
            .setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer: photo });
        await expect.poll(() => dropped, { timeout: 12000 }).toBeGreaterThan(0);
        await b.clock.fastForward(26000);
        await expect(b.locator('.device-sync__setup [role=status]')).toContainText('Retrying');
        expect(await image.getAttribute('src')).toBe(original);
        loseOffers = false;
        const code = (page: Page) => page.locator('.device-sync__code');
        await Promise.all([a, b].map(page => expect(code(page)).toBeVisible({ timeout: 30000 })));
        expect(await code(a).textContent()).toEqual(await code(b).textContent());
        await expect(button(b, 'Remove device')).toHaveCount(0);
        await confirmMeshPair(a, b);
        await expectMemberControls(b);
        await expectMembers(b, ['Laptop']);
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('Firefox and WebKit can pair when discovery loses separate ICE candidates', { tag: '@pair-retry' },
    async ({ browser, baseURL, playwright }) => {
        test.skip(!test.info().project.metadata.webkitReceiver, 'Requires the Firefox to mobile WebKit fixture.');
        test.setTimeout(60_000 + crossBrowserComparisonMs);
        let dropped = 0;
        const server = relay(content => {
            if (!JSON.parse(content).candidate) return false;
            dropped++;
            return true;
        });
        const stun = await startLoopbackStun();
        let phone: Browser | undefined;
        const contexts: BrowserContext[] = [];
        try {
            phone = await playwright.webkit.launch({ headless: true });
            const pages: Page[] = [];
            for (const engine of [browser, phone]) {
                const context = await engine.newContext({
                    ...(engine === phone ? playwright.devices['iPhone 13'] : {}), baseURL, serviceWorkers: 'block'
                });
                contexts.push(context);
                await server.install(context);
                const page = await context.newPage();
                await visitApp(page);
                await configure(page, engine === phone ? 'Phone' : 'Laptop', true, stun.url);
                pages.push(page);
            }
            const [owner, member] = pages;
            await createNetwork(owner);
            // Keep the same invitation, the real ICE timers and manual approval.
            await inviteMember(owner, member, { viaFile: true });
            expect(dropped).toBeGreaterThan(0);
            await expectMembers(member, ['Laptop']);
        } finally {
            stun.close();
            await Promise.all(contexts.map(context => context.close()));
            await phone?.close();
        }
    });

test('a new import keeps the device list without exposing the locked vault', async ({ browser, baseURL }) => {
    test.setTimeout(90000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            if (!i) await open(page, await vault('Original'));
            await configure(page, i ? 'Private phone' : 'Laptop', !!i);
            return page;
        }));
        await pair(a, b);
        const name = a.locator('.device-sync__peer').getByText('Private phone', { exact: true });
        await expect(name).toBeVisible();
        await backFromSyncPanel(a);
        await activateVaultUtility(a, 'Lock');
        await open(a, await vault('Unrelated'));
        async function expectUnrelatedVault() {
            await openMeshFromExtensions(a);
            await expandMembers(a);
            await expect(name).toBeVisible();
            await expect(meshSetup(a).add).toBeVisible();
            await expandDeviceOptions(a, 'Private phone');
            await expect(button(a, 'Remove device')).toBeVisible();
            await expect(button(a, 'Unlock a saved vault')).toHaveCount(0);
            await selectMeshTab(a, 'Vaults');
            await expect(vaultPanel(a, 'Original')).toHaveCount(0);
            await expect(shareAll(a, 'Unrelated')).not.toBeChecked();
        }
        await expectUnrelatedVault();
        await a.reload();
        const unlock = async (vaultName: string) => {
            await a.locator('[data-vault="' + vaultName + '"]').click();
            await a.locator('#password').fill(password);
            await a.locator('#unlock').click();
            await expect(row(a, vaultName + ' Maps')).toBeVisible();
        };
        await unlock('Unrelated');
        await expectUnrelatedVault();
        await backFromSyncPanel(a);
        await activateVaultUtility(a, 'Lock');
        await unlock('Original');
        await openMeshFromExtensions(a);
        await expandMembers(a);
        await expect(name).toBeVisible();
        await expandDeviceOptions(a, 'Private phone');
        await expect(button(a, 'Remove device')).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

async function rejectDifferentNetworks(first: Page, second: Page) {
    // The peer which sees the incompatible signed roles first can close the
    // connection before its partner receives the same role disclosure.
    const errors = await Promise.all([first, second].map(async page => {
        const { setup, show } = meshSetup(page);
        const error = setup.getByRole('alert');
        await expect(error).toBeVisible({ timeout: comparisonMs });
        await expect(show).toBeEnabled();
        await expect(page.locator('.device-sync__code, .mesh-join-request')).toHaveCount(0);
        return error.innerText();
    }));
    expect(errors).toContain('Leave your current network before joining another one.');
}

test('a new network keeps its owner before the first invitation and rejects another web network', async ({ browser, baseURL }) => {
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [home, work] = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await configure(page, index ? 'Work' : 'Home', true);
            await createNetwork(page);
            return page;
        }));
        expect(server.addresses.size).toBe(0);
        await home.reload();
        await button(home, 'Set up Mesh').click();
        await expect(meshSetup(home).add).toBeVisible();
        await expect(meshSetup(home).join).toHaveCount(0);
        await expect(button(home, 'Create network')).toHaveCount(0);
        await expect(home.locator('.device-sync__peer')).toHaveCount(0);

        await meshSetup(work).invite();
        const qr = work.locator('.device-sync__setup img');
        const photo = { name: 'work.png', mimeType: 'image/png', buffer: await qr.screenshot() };
        await meshSetup(home).add.click();
        await meshSetup(home).picker.setInputFiles(photo);
        await rejectDifferentNetworks(home, work);
        await expect(home.locator('.device-sync__code, .device-sync__peer')).toHaveCount(0);
        await expect(meshSetup(home).show).toBeVisible();
        await meshSetup(home).back.click();
        await expect(meshSetup(home).setup.getByRole('alert')).toHaveCount(0);
        await expect(meshSetup(home).add).toBeVisible();
        await expect(qr).toHaveCount(0);
        await expect(work.locator('.device-sync__peer')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('all three browsers discover each other after owner invitations and only the owner can remove members', async ({ browser, baseURL }) => {
    test.setTimeout(150000);
    const server = relay();
    const names = ['Laptop', 'Phone', 'Tablet'];
    const contexts = await Promise.all(names.map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            if (!index) await open(page, await vault('Travel'));
            await configure(page, names[index], index !== 0);
            return page;
        }));
        const [owner, phone, tablet] = pages;
        await pair(owner, phone);
        await inviteMember(owner, tablet, { viaFile: true });

        // Only the owner exchanged invitations. The other two browsers must
        // discover each other and establish their own live session.
        await expectThreeConnected(pages, names);
        await Promise.all([phone, tablet].map(page => expectMemberControls(page)));
        for (const name of ['Phone', 'Tablet']) {
            await expandDeviceOptions(owner, name);
            await expect(button(owner, 'Remove device')).toBeVisible();
        }
        await selectMeshTab(owner, 'Vaults');
        const share = shareAll(owner);
        await share.click();
        await expect(share).toBeChecked();
        for (const member of [phone, tablet]) {
            await selectMeshTab(member, 'Vaults');
            await expect(button(member, 'Open shared vault')).toBeVisible({ timeout: 30000 });
            await expect(member.locator('.vault-offer')).toContainText('Original owner · Laptop');
        }
        await expandDeviceOptions(owner, 'Tablet');
        const target = owner.locator('.device-sync__peer').filter({ has: owner.getByText('Tablet', { exact: true }) });
        owner.once('dialog', dialog => dialog.accept());
        await target.getByRole('button', { name: 'Remove device', exact: true }).click();
        await Promise.all([
            expectMembers(owner, ['Phone']),
            expectMembers(phone, ['Laptop']),
            expect(button(tablet, 'Finish leaving')).toBeVisible({ timeout: 35000 })
        ]);
        for (const page of [owner, phone]) {
            await expect(page.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 30000 });
        }
        await selectMeshTab(owner, 'Vaults');
        await expect(share).toBeChecked();
        await selectMeshTab(phone, 'Vaults');
        await expect(button(phone, 'Open shared vault')).toBeVisible();
        await expectMemberControls(phone);
        await expect(tablet.locator('.device-sync__peer, .vault-offer, .device-sync__setup')).toHaveCount(0);
        await tablet.reload();
        await button(tablet, 'Set up Mesh').click();
        await button(tablet, 'Finish leaving').click();
        await expect(tablet.getByText('No other devices in this browser profile.')).toBeVisible();
        await selectMeshTab(tablet, 'Vaults');
        await expect(button(tablet, 'Open shared vault')).toHaveCount(0);
        await phone.reload();
        await button(phone, 'Set up Mesh').click();
        await expectMembers(phone, ['Laptop']);
        await selectMeshTab(phone, 'Vaults');
        await expect(button(phone, 'Open shared vault')).toBeVisible({ timeout: 30000 });
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('a member can join another network only after leaving its current network', async ({ browser, baseURL }) => {
    test.setTimeout(100000);
    const server = relay();
    const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [home, phone, work] = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            if (index === 1) await open(page, await vault('Personal'));
            await configure(page, ['Home', 'Phone', 'Work'][index], index !== 1);
            return page;
        }));
        await pair(home, phone);
        const members = phone.locator('.device-sync__member-name strong');
        await expect(members).toHaveText(['Home']);
        await expect(phone.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 30000 });
        await expectMemberControls(phone);
        await createNetwork(work);
        await meshSetup(work).invite();
        const qr = work.locator('.device-sync__setup img');
        const photo = { name: 'work.png', mimeType: 'image/png', buffer: await qr.screenshot() };
        await meshSetup(phone).add.click();
        await meshSetup(phone).picker.setInputFiles(photo);
        await rejectDifferentNetworks(phone, work);
        await expect(phone.locator('.device-sync__code, .mesh-join-request')).toHaveCount(0);
        await expect(work.locator('.device-sync__peer')).toHaveCount(0);
        await expect(members).toHaveText(['Home']);
        await expect(home.locator('.device-sync__member-name strong')).toHaveText(['Phone']);

        await selectMeshTab(phone, 'Settings');
        await button(phone, 'Leave network').click();
        const preview = phone.locator('.device-sync__leave');
        await expect(preview.locator('.device-sync__leave-vault')).toHaveCount(0);
        await preview.getByRole('button', { name: 'Confirm and leave', exact: true }).click();
        await selectMeshTab(phone, 'Devices');
        await expect(phone.getByText('No other devices in this browser profile.')).toBeVisible();
        await expect(phone.getByLabel('Enable device sync')).toBeChecked();
        await selectMeshTab(phone, 'Vaults');
        await expect(vaultPanel(phone, 'Personal')).toBeVisible();

        await selectMeshTab(phone, 'Devices');
        await meshSetup(phone).join.click();
        await meshSetup(work).show.click();
        await meshSetup(phone).picker.setInputFiles({ ...photo, buffer: await qr.screenshot() });
        await approvePair(work, phone);
        await expect(members).toHaveText(['Work']);
        await expect(phone.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 30000 });
        await selectMeshTab(phone, 'Vaults');
        await expect(shareAll(phone, 'Personal')).not.toBeChecked();
        await selectMeshTab(work, 'Vaults');
        await expect(work.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await phone.reload();
        await phone.locator('#password').fill(password);
        await phone.locator('#unlock').click();
        await expect(row(phone, 'Personal Maps')).toBeVisible();
        await openMeshFromExtensions(phone);
        await expandMembers(phone);
        await expect(members).toHaveText(['Work']);
        await expectMemberControls(phone);
        await selectMeshTab(phone, 'Vaults');
        await expect(shareAll(phone, 'Personal')).not.toBeChecked();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('leaving a network keeps received vaults available locally after explicit confirmation', async ({ browser, browserName, baseURL }) => {
    test.setTimeout(105000);
    const server = relay();
    const contexts = await Promise.all([false, true].map(hasTouch => browser.newContext({ baseURL, serviceWorkers: 'block', hasTouch })));
    const stun = browserName === 'webkit' ? await startLoopbackStun() : undefined;
    try {
        const [owner, phone] = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await open(page, await vault(index ? 'Personal' : 'Travel'));
            await configure(page, index ? 'Phone' : 'Laptop', false, stun?.url);
            return page;
        }));
        await pair(owner, phone);
        await selectMeshTab(owner, 'Vaults');
        await shareAll(owner).click();
        await selectMeshTab(phone, 'Vaults');
        await button(phone, 'Open shared vault').click({ timeout: 30000 });
        const dialog = phone.locator('.multi-vault-open');
        await dialog.locator('#password').fill(password);
        await dialog.locator('#unlock').click();
        await expect(dialog).toHaveCount(0);
        const received = phone.locator('.open-vaults__item').filter({ hasText: 'Travel.kdbx' });
        await expect(received.locator('.vault-sync-indicator')).toHaveAttribute('data-status', 'confirmed', { timeout: 30000 });
        await received.locator('.open-vaults__select').click();
        await expect(vaultSummary(phone)).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        await expectSharingDirection(phone, 'Received');
        const preview = phone.locator('.device-sync__leave');
        const listed = preview.locator('.device-sync__leave-vault');
        const consent = preview.getByRole('checkbox');
        const confirm = preview.getByRole('button', { name: 'Confirm and leave', exact: true });
        const cancel = preview.getByRole('button', { name: 'Cancel', exact: true });
        const download = listed.getByRole('button', { name: 'Download backup', exact: true });
        await openMeshFromExtensions(phone);
        await selectMeshTab(phone, 'Settings');
        await button(phone, 'Leave network').click();
        await expect(listed).toContainText('Open on this device');
        await expect(consent).toBeEnabled();
        await expect(confirm).toBeDisabled();
        await cancel.click();
        await backFromSyncPanel(phone);
        await activateVaultUtility(phone, 'Lock');
        const saved = phone.locator('.vault-row');
        await expect(saved).toHaveCount(2);
        await button(phone, 'Set up Mesh').click();

        async function review() {
            await selectMeshTab(phone, 'Settings');
            await button(phone, 'Leave network').click();
            await expect(listed).toHaveCount(1);
            await expect(listed).toContainText('Travel');
            await expect(listed).not.toContainText('Personal');
            await expect(download).toBeEnabled();
            await expect(consent).toBeEnabled();
            await expect(consent).not.toBeChecked();
            await expect(confirm).toBeDisabled();
            const label = preview.getByText(/^Stop syncing with this network and keep my local copies/);
            await label.tap();
            await expect(consent).toBeChecked();
            await expect(confirm).toBeEnabled();
            await consent.tap();
            await expect(consent).not.toBeChecked();
            await expect(confirm).toBeDisabled();
            await consent.check();
            await expect(confirm).toBeEnabled();
        }
        await review();
        await cancel.click();
        await expandMembers(phone);
        await expect(phone.locator('.device-sync__member-name strong')).toHaveText(['Laptop']);
        await phone.reload();
        await expect(saved).toHaveCount(2);
        await button(phone, 'Set up Mesh').click();
        await review();
        const [backup] = await Promise.all([phone.waitForEvent('download'), download.click()]);
        const copy = await kdbx.Kdbx.load(Uint8Array.from(await readFile(await backup.path())).buffer,
            new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
        expect(copy.getDefaultGroup().entries.map(entry => entry.fields.get('Title'))).toContain('Travel Maps');
        await expect(consent).toBeChecked();
        await expect(confirm).toBeEnabled();
        await confirm.click();
        await selectMeshTab(phone, 'Devices');
        await expect(phone.getByText('No other devices in this browser profile.')).toBeVisible();
        await phone.reload();
        await expect(saved).toHaveCount(2);
        await expect(phone.locator('.vault-row[data-vault="Personal"]')).toBeVisible();
        const local = saved.filter({ hasText: 'Travel' });
        await expect(local).toContainText('Local copy · Sharing stopped');
        await local.click();
        await phone.locator('#password').fill(password);
        await phone.locator('#unlock').click();
        await expect(row(phone, 'Travel Maps')).toBeVisible();
        await expect(phone.locator('.list__vault .vault-share')).toHaveText('Sharing stopped');
        await openMeshFromExtensions(phone);
        await expect(phone.getByText('No other devices in this browser profile.')).toBeVisible();
        await backFromSyncPanel(owner);
        await expect(row(owner, 'Travel Maps')).toBeVisible();
    } finally {
        stun?.close();
        await Promise.all(contexts.map(context => context.close()));
    }
});

test('one pairing, explicit vault consent, interruption, conflict review and locking', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const [personal, work] = await Promise.all([vault('Personal'), vault('Work')]);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            await context.addInitScript(() => {
                const counts: number[] = [];
                window.syncIceCounts = counts;
                window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
                    construct(target, args, newTarget) {
                        // Instrument the real constructor without dropping the room’s ICE safeguards.
                        const connection = Reflect.construct(target, args, newTarget);
                        counts.push(connection.getConfiguration().iceServers?.length ?? 0);
                        return connection;
                    }
                });
            });
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, personal);
            await activateVaultUtility(p, 'Open another vault');
            await open(p, work);
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        const [a, b] = pages;
        const both = (fn: (page: Page) => Promise<unknown>) => Promise.all(pages.map(fn));
        const back = () => both(backFromSyncPanel);
        const enabled = (value: boolean) => both(p => p.getByLabel('Enable device sync').setChecked(value));
        const confirmed = () => both(async p => {
            const personal = await expandVaultDetails(p, 'Personal');
            await expect(personal.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 25000 });
        });
        expect(server.addresses.size).toBe(0);
        await pair(a, b);
        await both(async p => {
            if (p === a) await expect(button(p, 'Remove device')).toBeVisible();
            else await expectMemberControls(p);
            await expandVaultDetails(p, 'Work');
            await expect(vaultPanel(p, 'Work').locator('details.vault-links')).toHaveJSProperty('open', false);
            await linkCopies(p, 'Work');
            await linkCopies(p, 'Personal');
            await expect(checkbox(p, 'Work')).not.toBeChecked();
            await expect(checkbox(p, 'Personal')).not.toBeChecked();
        });
        await checkbox(a, 'Personal').click();
        await expect(checkbox(a, 'Personal')).toBeChecked();
        await expect(checkbox(b, 'Personal')).not.toBeChecked();
        // Device presence is independent of a grant on the other side.
        await selectMeshTab(a, 'Devices');
        await expect(a.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 25000 });
        await selectMeshTab(a, 'Vaults');
        await expect(vaultPanel(a, 'Personal')).toContainText('Waiting for vault confirmation');
        await backFromSyncPanel(a);
        // The overview must not attach Personal's receipt to a different vault.
        await expect(vaultSummary(a)).toHaveCount(0);
        await a.locator('.open-vaults__select').filter({ hasText: 'Personal' }).click();
        await expect(vaultSummary(a)).toHaveAttribute('title', 'Mesh · 0 of 1 confirmed');
        const pending = await openVaultReceipts(a);
        await expect(pending.locator('.vault-receipts__mark')).toHaveAttribute('title', 'Waiting for vault confirmation');
        await closeVaultReceipts(a);
        await pickVault(a, 'All open vaults');
        await expect(vaultSummary(a)).toHaveCount(0);
        await openMeshFromExtensions(a);
        await checkbox(b, 'Personal').click();
        await expect(checkbox(b, 'Personal')).toBeChecked();
        await confirmed();
        const type = a.getByLabel('Device type for Phone', { exact: true });
        await both(p => selectMeshTab(p, 'Devices'));
        await both(p => expect(p.getByText('1 of 1 online', { exact: true })).toBeVisible());
        await expandDeviceOptions(a, 'Phone');
        await expect(type).toHaveValue('');
        await expect(type.locator('option[value="headless"]')).toHaveCount(0);
        await type.selectOption('mobile');
        await expect(type).toHaveValue('mobile');
        await confirmed();
        await enabled(false);
        await both(p => selectMeshTab(p, 'Devices'));
        await both(p => expect(p.getByText('0 of 1 online', { exact: true })).toBeVisible());
        await expect.poll(() => server.clients.size).toBe(0);
        await back();
        await both(p => expect(p.locator('.vault-p2p, .vault-sync-indicator')).toHaveCount(0));
        await Promise.all([edit(a, 'Personal Maps', 'Map A', false, 'synthetic-local'), edit(b, 'Personal Maps', 'Map B', false, 'synthetic-peer')]);
        await edit(a, 'Work Maps', 'Private map');
        await both(openMeshFromExtensions);
        await expandDeviceOptions(a, 'Phone');
        await expect(type).toHaveValue('mobile');
        await enabled(true);
        await back();
        await both(p => expect(button(p, 'Review changes')).toBeVisible({ timeout: 25000 }));
        const openVaults = a.locator('.open-vaults__item');
        await expect(openVaults.filter({ hasText: 'Work' }).locator('.vault-sync-indicator')).toHaveCount(0);
        await expect(openVaults.filter({ hasText: 'Personal' }).locator('.vault-sync-indicator')).toHaveAttribute('data-status', 'review');
        await button(a, 'Review changes').click();
        const review = a.getByRole('dialog', { name: 'Review changes in Personal' });
        const title = review.getByRole('group', { name: /Personal Maps · Title/ });
        const secret = review.getByRole('group', { name: /Personal Maps · Password/ });
        const save = button(a, 'Save and sync');
        await expect(save).toBeDisabled();
        await expect(secret).not.toContainText('synthetic-');
        await title.getByText('This device', { exact: true }).click();
        await expect(review).toContainText('1 of 2 selected · 1 remaining');
        await expect(save).toBeDisabled();
        await button(a, 'Show values').click();
        await expect(secret).toContainText('synthetic-local');
        await expect(secret).toContainText('synthetic-peer');
        await a.evaluate(() => window.dispatchEvent(new Event('blur')));
        await expect(secret).not.toContainText('synthetic-');
        await secret.getByText('Phone', { exact: true }).click();
        await expect(review.locator('.conflict-choices__entry')).toHaveCount(1);
        await expect(review).toContainText('2 of 2 selected · 0 remaining');
        await expect(save).toBeEnabled();
        await button(a, 'Cancel').click();
        await expect(review).toHaveCount(0);
        await button(a, 'Review changes').click();
        await expect(review).toContainText('0 of 2 selected · 2 remaining');
        await expect(secret).not.toContainText('synthetic-');
        await title.getByText('This device', { exact: true }).click();
        await secret.getByText('Phone', { exact: true }).click();
        await save.click();
        await expect(row(b, 'Map A')).toBeVisible({ timeout: 25000 });
        await expect(row(b, 'Work Maps')).toBeVisible();
        await expect(row(b, 'Private map')).toHaveCount(0);
        await row(b, 'Map A').click();
        await button(b, 'Edit').click();
        await expect(b.locator('.entry-editor').getByLabel('Password', { exact: true })).toHaveValue('synthetic-peer');
        await b.locator('.entry-editor').getByRole('button', { name: 'Cancel', exact: true }).click();
        await both(openMeshFromExtensions);
        await confirmed();
        // Resolving the conflict must not destroy either original, or copy
        // anything to the unrelated vault that is also unlocked here.
        await both(p => expect(p.getByText('Conflict copies (2)', { exact: true })).toHaveCount(1));
        const recovery = a.getByRole('region', { name: 'Personal', exact: true });
        await recovery.getByText('Conflict copies (2)', { exact: true }).click();
        const copies = recovery.getByRole('button', { name: 'Download KDBX', exact: true });
        await expect(copies).toHaveCount(2);
        const titles: string[] = [];
        for (const copy of await copies.all()) {
            const [download] = await Promise.all([
                a.waitForEvent('download', { timeout: 15000 }), copy.click({ timeout: 10000 })
            ]);
            const bytes = await readFile(await download.path());
            const db = await kdbx.Kdbx.load(Uint8Array.from(bytes).buffer,
                new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
            titles.push(...db.getDefaultGroup().entries.map(entry => String(entry.fields.get('Title'))));
        }
        expect(titles.sort()).toEqual(['Map A', 'Map B', 'Personal Transit', 'Personal Transit']);
        // A change of connection refreshes receipts, but both local copies
        // must remain available without reopening the disclosure.
        await a.context().setOffline(true);
        await expandMembers(a);
        await expect(a.locator('.device-sync__member [data-presence]')).toHaveAttribute('title', 'This browser is offline');
        await selectMeshTab(a, 'Vaults');
        await expect(copies).toHaveCount(2);
        const previous = server.subscriptions.total;
        await a.context().setOffline(false);
        await selectMeshTab(a, 'Devices');
        await expect(a.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 25000 });
        // The loopback service only forwards live events. Check that the
        // actual client also opts out of replay on every new subscription.
        expect(server.subscriptions.total).toBeGreaterThan(previous);
        expect(server.subscriptions.liveOnly).toBe(server.subscriptions.total);
        await selectMeshTab(a, 'Vaults');
        await expect(copies).toHaveCount(2);
        const unrelated = await expandVaultDetails(a, 'Work');
        await expect(unrelated.getByText(/Conflict copies/)).toHaveCount(0);
        await back();
        await both(p => activateVaultUtility(p, 'Lock'));
        await both(async p => {
            await button(p, 'Set up Mesh').click();
            await expect(p.getByText('1 of 1 online', { exact: true })).toBeVisible({ timeout: 30000 });
            await expect(p.locator('.device-sync__vault, .vault-sharing')).toHaveCount(0);
        });
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
        await both(async p => {
            const counts = await p.evaluate(() => window.syncIceCounts);
            expect(counts.length).toBeGreaterThan(0);
            expect(new Set(counts)).toEqual(new Set([0]));
        });
        await expect(a.getByText(/Conflict copies/)).toHaveCount(0);
        await a.reload();
        await a.locator('.vault-row[data-vault="Personal"]').click();
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        await expect(row(a, 'Map A')).toBeVisible();
        await openMeshFromExtensions(a);
        await a.getByLabel('Enable device sync').uncheck();
        await expandDeviceOptions(a, 'Phone');
        a.once('dialog', dialog => dialog.accept());
        await button(a, 'Remove device').click();
        await expect(button(a, 'Remove device')).toHaveCount(0);
        await a.setViewportSize({ width: 320, height: 640 });
        await expandVaultDetails(a, 'Personal');
        await recovery.getByText('Conflict copies (2)', { exact: true }).click();
        await expect(copies.first()).toBeVisible();
        expect(await recovery.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        const remove = recovery.getByRole('button', { name: 'Delete copy', exact: true }).first();
        a.once('dialog', dialog => dialog.dismiss());
        await remove.click();
        await expect(copies).toHaveCount(2);
        a.once('dialog', dialog => dialog.accept());
        await remove.click();
        await expect(copies).toHaveCount(1);
        await expect(recovery.getByText('Conflict copies (1)', { exact: true })).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('reimporting an older file cannot replace a confirmed vault or inherit its pairing', async ({ browser, baseURL }) => {
    test.setTimeout(100000);
    const older = await vault('Travel');
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await open(page, older);
            await configure(page, index ? 'Phone' : 'Laptop');
            return page;
        }));
        const [a, b] = pages;
        await pair(a, b);
        for (const page of pages) {
            await linkCopies(page);
            await checkbox(page, 'Travel').click();
            await expect(checkbox(page, 'Travel')).toBeChecked();
        }
        const confirmed = async (page: Page) => {
            const travel = await expandVaultDetails(page, 'Travel');
            await expect(travel.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 25000 });
        };
        await Promise.all(pages.map(confirmed));
        for (const page of pages) await backFromSyncPanel(page);
        await edit(a, 'Travel Maps', 'Current tickets');
        await expect(row(b, 'Current tickets')).toBeVisible({ timeout: 25000 });
        await openMeshFromExtensions(a);
        await confirmed(a);
        await backFromSyncPanel(a);
        await activateVaultUtility(a, 'Lock');
        await open(a, older);
        await expect(a.locator('.vault-p2p')).toHaveCount(0);
        await openMeshFromExtensions(a);
        await expandVaultDetails(a, 'Travel (2)');
        await expect(a.getByRole('region', { name: 'Travel (2)', exact: true })).toBeVisible();
        await expect(a.getByText('Browser storage · Mesh off')).toBeVisible();
        await a.reload();
        await expect(a.locator('.vault-row')).toHaveCount(2);
        await a.locator('.vault-row[data-vault="Travel"]').click();
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        await expect(row(a, 'Current tickets')).toBeVisible();
        await openMeshFromExtensions(a);
        await confirmed(a);
        await expect(row(b, 'Current tickets')).toBeVisible();
        await expect(row(b, 'Travel Maps')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('three profiles reconnect, protect an active draft and stop one sync on both sides', async ({ browser, baseURL }) => {
    test.setTimeout(150000);
    const file = await vault('Travel');
    const server = relay();
    const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, file);
            await configure(p, ['Laptop', 'Phone', 'Tablet'][i]);
            return p;
        }));
        const [laptop, phone, tablet] = pages;
        const confirmed = async (n: number) => {
            const travel = await expandVaultDetails(laptop, 'Travel');
            await expect(travel.getByText(n + ' selected · ' + n + ' synced before · ' + n + ' confirmed this version'))
                .toBeVisible({ timeout: 30000 });
        };
        await pair(laptop, phone);
        await Promise.all([laptop, phone].map(p => linkCopies(p)));
        await checkbox(laptop, 'Travel').click();
        await checkbox(phone, 'Travel').click();
        await confirmed(1);
        // The expanded network settings must keep their own disclosure state across pairing.
        await selectMeshTab(laptop, 'Settings');
        await expect(laptop.locator('.device-sync__network textarea').first()).toBeVisible();
        await selectMeshTab(laptop, 'Devices');
        await expect(meshSetup(laptop).add).toBeVisible();
        await inviteMember(laptop, tablet);
        await selectMeshTab(laptop, 'Vaults');
        const tabletGrant = laptop.getByRole('checkbox', { name: 'Sync Travel with Tablet' });
        await expect(tabletGrant).not.toBeChecked();
        await tabletGrant.click();
        await linkCopies(tablet);
        const syncWithLaptop = tablet.getByRole('checkbox', { name: 'Sync Travel with Laptop', exact: true });
        await syncWithLaptop.click();
        await confirmed(2);
        await selectMeshTab(laptop, 'Devices');
        await expect(laptop.getByText('2 of 2 online', { exact: true })).toBeVisible();
        await expectMemberControls(phone);
        await expectMemberControls(tablet);
        await Promise.all(pages.map(backFromSyncPanel));
        const summary = vaultSummary(laptop);
        await expect(summary).toHaveAttribute('title', 'Mesh · 2 of 2 confirmed');
        const overview = await openVaultReceipts(laptop);
        await expect(overview.locator('.vault-device-row[data-receipt="confirmed"]')).toHaveCount(2);
        await closeVaultReceipts(laptop);
        await contexts[2].setOffline(true);
        await expect(vaultSummary(tablet)).toHaveAttribute('title', 'Mesh · Waiting for device');
        await row(tablet, 'Travel Transit').click();
        await button(tablet, 'Edit').click();
        const editor = tablet.locator('.entry-editor');
        const title = editor.getByLabel('Title', { exact: true });
        await expect(vaultSummary(tablet)).toHaveAttribute('title', 'Mesh · Waiting for device');
        await title.fill('New tickets');
        await expect(tablet.locator('#sync-state')).toHaveText('Unsaved draft');
        await expect(vaultSummary(tablet)).toHaveAttribute('title', 'Mesh · Waiting for device');
        await edit(phone, 'Travel Maps', 'Hiking maps');
        await expect(row(laptop, 'Hiking maps')).toBeVisible({ timeout: 25000 });
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 2 confirmed', { timeout: 10000 });
        await openVaultReceipts(laptop);
        await expect(overview.locator('.vault-device-row[data-receipt="confirmed"]')).toHaveCount(1);
        await expect(overview.locator('time[title^="Last confirmed"]')).toHaveCount(2);
        await closeVaultReceipts(laptop);
        await laptop.setViewportSize({ width: 390, height: 844 });
        await openVaultReceipts(laptop);
        await expect(overview.getByText('Phone', { exact: true })).toBeVisible();
        await expect(overview.getByText('Tablet', { exact: true })).toBeVisible();
        expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await laptop.screenshot({ path: test.info().outputPath('phone-receipts.png') });
        await closeVaultReceipts(laptop);
        await laptop.setViewportSize({ width: 1200, height: 800 });
        await contexts[2].setOffline(false);
        await expect(title).toHaveValue('New tickets');
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        await expect(row(tablet, 'Hiking maps')).toBeVisible({ timeout: 30000 });
        await expect(row(phone, 'New tickets')).toBeVisible({ timeout: 30000 });
        await openMeshFromExtensions(laptop);
        await confirmed(2);
        await linkCopies(laptop);
        await tabletGrant.click();
        await confirmed(1);
        await expect(tablet.locator('.vault-p2p')).toHaveCount(0, { timeout: 30000 });
        await openMeshFromExtensions(tablet);
        await expectMemberControls(tablet);
        await expectStopped(tablet);
        await expect(syncWithLaptop).not.toBeChecked();
        await backFromSyncPanel(tablet);
        await backFromSyncPanel(laptop);
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        await edit(laptop, 'Hiking maps', 'Maps for phone only');
        await expect(row(phone, 'Maps for phone only')).toBeVisible({ timeout: 25000 });
        await expect(row(tablet, 'Hiking maps')).toBeVisible();
        await expect(row(tablet, 'Maps for phone only')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('Mesh and a linked file are exclusive per vault without losing the pairing', async ({ browser, baseURL, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses a writable Chromium file handle in place of a native picker.');
    test.setTimeout(120000);
    const travel = await vault('Travel');
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await mockLinkPicker(p, travel.name);
            await p.goto('/next.html');
            await open(p, travel);
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        await pair(a, b);
        await Promise.all([a, b].map(p => linkCopies(p)));
        await checkbox(a, 'Travel').click();
        await checkbox(b, 'Travel').click();
        await expect(a.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 30000 });
        await backFromSyncPanel(a);
        const local = a.getByRole('checkbox', { name: 'Link to local file' });
        const summary = vaultSummary(a);
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        await expect(local).toHaveCount(0);
        await activateVaultUtility(a, 'Extensions');
        await button(a, 'Linked local file').click();
        await expect(a.getByText('Stop syncing this vault before linking a local file.')).toBeVisible();
        await expect(local).toHaveCount(0);
        await button(a, 'Back to vault').click();
        await activateVaultUtility(a, 'Lock');
        await expect(a.locator('#password')).toBeVisible();
        await a.reload();
        await expect(a.getByText('Manage this vault’s sync method after unlocking.')).toBeVisible();
        await expect(local).toHaveCount(0);
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        // A reload must wait for a new authenticated round, even with a saved receipt.
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed', { timeout: 25000 });

        // A second vault on the same pairing must keep receiving changes.
        const work = await vault('Work');
        await backFromSyncPanel(b);
        await Promise.all([a, b].map(async p => {
            await activateVaultUtility(p, 'Open another vault');
            await open(p, work);
            await openMeshFromExtensions(p);
            await linkCopies(p, 'Work');
            await checkbox(p, 'Work').click();
            await expandVaultDetails(p, 'Travel');
            await expect(p.getByText('1 selected · 1 synced before · 1 confirmed this version')).toHaveCount(2, { timeout: 30000 });
            await backFromSyncPanel(p);
        }));
        const card = (name: string) => a.locator('.open-vaults__item').filter({ hasText: name });
        const workStatus = card('Work').locator('.vault-sync-indicator');
        await expect(workStatus).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        const interrupted = await workStatus.evaluateHandle(summary => {
            const history = { interrupted: false, observer: new MutationObserver(() => {
                if (!summary.isConnected || summary.getAttribute('title') !== 'Mesh · 1 of 1 confirmed') history.interrupted = true;
            }) };
            history.observer.observe(document.body, { subtree: true, attributeFilter: ['title'], childList: true });
            return history;
        });
        const travelStatus = card('Travel').locator('.vault-sync-indicator');
        await card('Travel').locator('.open-vaults__select').click();
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        await openVaultReceipts(a);
        const stop = button(a, 'Stop syncing this vault');
        a.once('dialog', dialog => dialog.dismiss());
        await stop.click();
        await expect(travelStatus).toBeVisible();
        await expect(local).toHaveCount(0);
        a.once('dialog', dialog => dialog.accept());
        await stop.click();
        await expect(travelStatus).toHaveCount(0);
        await expect(summary).toHaveCount(0);
        await expect(local).toBeVisible();
        await expect(local).not.toBeChecked();
        await a.evaluate(() => sessionStorage.setItem('cancel-file-picker', '1'));
        await local.click();
        await expect(local).not.toBeChecked();
        await expect(travelStatus).toHaveCount(0);
        await a.evaluate(() => sessionStorage.removeItem('cancel-file-picker'));
        await local.click();
        await expect(local).toBeChecked();
        await expect(card('Travel').locator('.side__vault-location')).toHaveText('Linked local file');
        await expect(workStatus).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        expect(await interrupted.evaluate(state => {
            state.observer.disconnect();
            return state.interrupted;
        })).toBe(false);
        await edit(b, 'Work Maps', 'New work map');
        await card('Work').locator('.open-vaults__select').click();
        await expect(row(a, 'New work map')).toBeVisible({ timeout: 30000 });
        await card('Travel').locator('.open-vaults__select').click();
        await openMeshFromExtensions(a);
        await selectMeshTab(a, 'Vaults');
        await expect(a.getByText('Unlink this file to use Mesh. Your browser copy and the file on disk are kept.')).toBeVisible();
        await expect(checkbox(a, 'Travel')).toHaveCount(0);
        await expect(shareAll(a)).toHaveCount(0);
        await expandVaultDetails(a, 'Work');
        await expect(shareAll(a, 'Work')).toBeVisible();
        await expandDeviceOptions(a, 'Phone');
        await expect(button(a, 'Remove device')).toBeVisible();
        await backFromSyncPanel(a);
        await local.click();
        await expect(local).not.toBeChecked();
        await openMeshFromExtensions(a);
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).toBeVisible();
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await linkCopies(a, 'Work');
        await expect(checkbox(a, 'Work')).toBeChecked();
        await openMeshFromExtensions(b);
        await expectStopped(b);
        await expect(checkbox(b, 'Travel')).not.toBeChecked();
        await linkCopies(b, 'Work');
        await expect(checkbox(b, 'Work')).toBeChecked();
        await expectMemberControls(b);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

async function shareWithEmptyDevice(contexts: BrowserContext[], server: ReturnType<typeof relay>,
    stun = '', turn?: Awaited<ReturnType<typeof startLoopbackTurn>>) {
    const [a, b] = await Promise.all(contexts.map(async (context, i) => {
        await server.install(context);
        if (turn) await observeTestPaths(context, !test.info().project.metadata.expectDirect);
        const p = await context.newPage();
        await visitApp(p);
        if (!i) await open(p, await vault('Travel'));
        return p;
    }));
    // Firefox needs focus to edit a textarea. Finish each device's setup
    // before giving the other page focus, even when both load concurrently.
    for (const p of [a, b]) {
        await p.bringToFront();
        await configure(p, p === b ? 'Phone' : 'Laptop', p === b, stun);
        await turn?.enable(p);
    }
    await b.emulateMedia({ colorScheme: 'dark' });
    // Preserve mobile WebKit's viewport, which excludes the browser controls.
    if (b.viewportSize()?.width !== 390) await b.setViewportSize({ width: 390, height: 844 });
    const offers = b.locator('details.vault-offers');
    const openShared = offers.getByRole('button', { name: 'Open shared vault', exact: true });
    await pair(a, b);
    for (const page of [a, b]) {
        await selectMeshTab(page, 'Vaults');
        const available = page.locator('details.vault-offers');
        await expect(available).toHaveJSProperty('open', true);
        await expect(available.locator(':scope > summary')).toContainText('Available vaults');
        await expect(page.locator('.device-sync__peer .vault-sharing, .device-sync__peer .vault-offers')).toHaveCount(0);
    }
    const local = await expandVaultDetails(a, 'Travel');
    await expect(local.locator('.vault-owner')).toHaveText('Original owner · Laptop (This device)');
    // The status and offer rows above the disclosure change height as the
    // first catalog arrives. Verify the empty session on both sides first.
    for (const page of [a, b]) {
        await expect(page.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await selectMeshTab(page, 'Devices');
        await expect(page.getByText('1 of 1 online', { exact: true })).toBeVisible();
        await selectMeshTab(page, 'Vaults');
    }
    await expect(local.locator('.vault-sharing').getByRole('checkbox')).toHaveCount(1);
    const share = shareAll(a);
    await expect(share).toBeVisible();
    await expect(share).not.toBeChecked();
    await expect(share).toHaveAccessibleDescription(historyWarning);
    await share.click();
    await expect(share).toBeChecked();
    await expect(a.getByText('Shared with Phone', { exact: true })).toBeVisible();
    await expect(a.getByText('1 selected · 0 synced before · 0 confirmed this version')).toBeVisible();
    await expectBrowserReceipts(a, ['Phone'], 'Waiting for vault confirmation');
    await expect(local.locator('details.vault-links')).toHaveCount(0);
    await expect(checkbox(a, 'Travel')).toHaveCount(0);
    await expect(openShared).toBeVisible({ timeout: 30000 });
    await expect(offers.locator('.vault-offer')).toContainText('Original owner · Laptop');
    expect(await b.locator('.device-sync').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(b.locator('#password')).not.toBeVisible();
    const confirmed = () => Promise.all([a, b].map(async p => {
        await expect(vaultSummary(p)).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await expect(button(p, 'Review changes')).toHaveCount(0);
    }));
    return { a, b, share, openShared, confirmed };
}

test('one vault checkbox shares with both members and withdraws both offers', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const { a: owner, b: phone, share, openShared } = await shareWithEmptyDevice(contexts, server);
        const third = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        contexts.push(third);
        await server.install(third);
        const tablet = await third.newPage();
        await tablet.goto('/next.html');
        await tablet.locator('#open-demo').click();
        await configure(tablet, 'Tablet');
        await selectMeshTab(owner, 'Devices');
        await inviteMember(owner, tablet, { viaFile: true });
        await expect(owner.getByText('2 of 2 online', { exact: true })).toBeVisible({ timeout: 30000 });
        await selectMeshTab(tablet, 'Vaults');
        await expect(tablet.locator('.device-sync__vault, .vault-sharing')).toHaveCount(0);
        await expect(tablet.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });

        // The new pairing must not inherit the grant the phone already has.
        await expect(openShared).toBeVisible();
        await selectMeshTab(owner, 'Vaults');
        await expect(share).toHaveJSProperty('indeterminate', true);
        const vault = await expectBrowserReceipts(owner, ['Phone'], 'Waiting for vault confirmation');
        const links = vault.locator('details.vault-links');
        await expect(links).toHaveJSProperty('open', false);
        await expect(links.getByLabel('Sync Travel with Tablet', { exact: true })).not.toBeChecked();
        await expect(links.getByLabel('Sync Travel with Phone', { exact: true })).toHaveCount(0);
        const stop = vaultPanel(owner, 'Travel').getByRole('button', { name: 'Stop sharing', exact: true });
        await stop.click();
        await expect(openShared).toHaveCount(0, { timeout: 30000 });
        await expect(share).toHaveJSProperty('indeterminate', false);
        await expect(share).not.toBeChecked();
        await expect(stop).toHaveCount(0);

        await share.click();
        await expect(share).toBeChecked();
        await expect(share).toHaveJSProperty('indeterminate', false);
        await expect(owner.getByText('2 selected · 0 synced before · 0 confirmed this version')).toBeVisible();
        await expectBrowserReceipts(owner, ['Phone', 'Tablet'], 'Waiting for vault confirmation');
        await expect(links).toHaveCount(0);
        await expect(checkbox(owner, 'Travel')).toHaveCount(0);
        for (const device of [phone, tablet]) {
            await expect(button(device, 'Open shared vault')).toBeVisible({ timeout: 30000 });
            await expect(device.locator('.vault-offer')).toContainText('Original owner · Laptop');
        }
        await share.click();
        await expect(share).not.toBeChecked();
        for (const device of [phone, tablet]) {
            await expect(device.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
            await expect(device.locator('.vault-offer')).toHaveCount(0);
        }
        await selectMeshTab(owner, 'Devices');
        await expect(owner.getByText('2 of 2 online', { exact: true })).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

async function receiveTravel(page: Page) {
    await selectMeshTab(page, 'Vaults');
    await button(page, 'Open shared vault').click({ timeout: 30000 });
    await page.locator('#password').fill(password);
    await page.locator('#unlock').click();
    const opened = row(page, 'Travel Maps');
    const error = page.locator('#unlock-error');
    await expect(opened.or(error)).toBeVisible();
    if (await error.isVisible()) throw Error('Shared vault failed to open. ' + (await error.innerText()));
    await expect(opened).toBeVisible();
}

test('two recipients sync edits and resolve conflicts without the owner or Headless', { tag: '@member-sync' }, async ({ browser, baseURL, playwright }) => {
    const mixed = test.info().project.metadata.webkitReceiver;
    test.setTimeout(180_000 + (mixed ? crossBrowserExtraMs : 0));
    const server = relay();
    const stun = await startLoopbackStun();
    const names = ['Laptop', 'Phone', 'Tablet'];
    const contexts: BrowserContext[] = [];
    let tabletBrowser: Browser | undefined;
    try {
        if (mixed) tabletBrowser = await playwright.webkit.launch({ headless: true });
        const pages: Page[] = [];
        for (const i of names.keys()) {
            const receiver = i === 2 ? tabletBrowser : undefined;
            const context = await (receiver ?? browser).newContext({
                ...(receiver ? playwright.devices['iPad Pro 11 landscape'] : {}),
                baseURL, serviceWorkers: 'block'
            });
            contexts.push(context);
            await server.install(context);
            const page = await context.newPage();
            await visitApp(page);
            if (i === 0) await open(page, await vault('Travel'));
            await configure(page, names[i], i !== 0, stun.url);
            pages.push(page);
        }
        const [owner, phone, tablet] = pages;
        const members = [phone, tablet];
        if (mixed) {
            expect(members.map(page => page.context().browser()?.browserType().name())).toEqual(['firefox', 'webkit']);
        }
        await createNetwork(owner);
        for (const member of members) await inviteMember(owner, member, { viaFile: true });
        await test.step('Wait for all three devices to discover one another', () =>
            expectThreeConnected(pages, names, mixed ? 60_000 : 35_000));
        await selectMeshTab(owner, 'Vaults');
        await shareAll(owner).click();
        await expect(shareAll(owner)).toBeChecked();
        for (const member of members) {
            await member.bringToFront();
            await receiveTravel(member);
        }
        await test.step('Confirm the shared version on all three devices before taking the owner offline', async () => {
            // Device presence and vault replication have separate channels.
            // A silent vault link can take 60s to expire, then back off for
            // 3–5s before the next tick. Give both receivers one shared window.
            const timeout = mixed ? 90_000 : 30_000;
            await Promise.all([
                expectBrowserReceipts(owner, ['Phone', 'Tablet'], 'Confirmed', 'Travel', timeout),
                ...members.map(member =>
                    expect(vaultSummary(member)).toHaveAttribute('title', 'Mesh · 2 of 2 confirmed', { timeout }))
            ]);
        });
        await contexts[0].close();

        await phone.bringToFront();
        await edit(phone, 'Travel Maps', 'Phone maps');
        await expect(row(tablet, 'Phone maps')).toBeVisible({ timeout: 30000 });
        await tablet.bringToFront();
        await edit(tablet, 'Travel Transit', 'Tablet tickets');
        await expect(row(phone, 'Tablet tickets')).toBeVisible({ timeout: 30000 });

        async function setTabletSync(enabled: boolean) {
            await tablet.bringToFront();
            await openMeshFromExtensions(tablet);
            await selectMeshTab(tablet, 'Settings');
            await tablet.getByLabel('Enable device sync').setChecked(enabled);
            await backFromSyncPanel(tablet);
        }
        await setTabletSync(false);
        await phone.bringToFront();
        await edit(phone, 'Phone maps', 'New routes');
        await expect(row(tablet, 'Phone maps')).toBeVisible();
        await setTabletSync(true);
        await expect(row(tablet, 'New routes')).toBeVisible({ timeout: 30000 });

        await setTabletSync(false);
        await edit(tablet, 'Tablet tickets', 'Train tickets');
        await phone.bringToFront();
        await edit(phone, 'New routes', 'City routes');
        await setTabletSync(true);
        for (const member of members) {
            await expect(row(member, 'Train tickets')).toBeVisible({ timeout: 30000 });
            await expect(row(member, 'City routes')).toBeVisible({ timeout: 30000 });
            await expect(button(member, 'Review changes')).toHaveCount(0);
        }

        await setTabletSync(false);
        await edit(tablet, 'City routes', 'West route');
        await phone.bringToFront();
        await edit(phone, 'City routes', 'East route');
        await setTabletSync(true);
        for (const member of members) {
            await expect(button(member, 'Review changes')).toBeVisible({ timeout: 30000 });
        }
        await button(tablet, 'Review changes').click();
        const review = tablet.getByRole('dialog', { name: 'Review changes in Travel' });
        await expect(review).toContainText('West route');
        await expect(review).toContainText('East route');
        await review.getByText('This device', { exact: true }).click();
        await button(tablet, 'Save and sync').click();
        await expect(row(phone, 'West route')).toBeVisible({ timeout: 30000 });
        for (const member of members) {
            await expect(row(member, 'Train tickets')).toBeVisible();
            await expect(button(member, 'Review changes')).toHaveCount(0);
            await openMeshFromExtensions(member);
            await expandVaultDetails(member, 'Travel');
            await expect(member.getByText('Conflict copies (2)', { exact: true })).toBeVisible();
        }
    } finally {
        stun.close();
        await Promise.all(contexts.map(context => context.close()));
        await tabletBrowser?.close();
    }
});

test('a received vault counts a later member only after sharing and version confirmation', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const server = relay();
    const stun = await startLoopbackStun();
    const contexts: BrowserContext[] = [];
    try {
        async function device(name: string, width: number, owner = false) {
            const context = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: { width, height: 844 } });
            contexts.push(context);
            await server.install(context);
            const page = await context.newPage();
            await visitApp(page);
            if (owner) await open(page, await vault('Travel'));
            await configure(page, name, !owner, stun.url);
            return page;
        }
        const phone = await device('iPhone', 390, true);
        const tablet = await device('iPad', 1024);
        await createNetwork(phone);
        await inviteMember(phone, tablet, { viaFile: true });
        await selectMeshTab(phone, 'Vaults');
        const share = shareAll(phone);
        await share.click();
        await receiveTravel(tablet);
        const summary = vaultSummary(tablet);
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed', { timeout: 30000 });

        const laptop = await device('Laptop', 1280);
        await selectMeshTab(phone, 'Devices');
        await inviteMember(phone, laptop, { viaFile: true });
        await button(laptop, 'View shared vaults').click();
        const empty = laptop.locator('details.vault-offers');
        await expect(empty.locator('summary')).toContainText(/Ask the vault owner|Other devices may still be offline/, { timeout: 30000 });
        await expect(empty.locator('.vault-offer')).toHaveCount(0);
        await empty.locator('summary').click();
        await expect(empty.locator('summary')).toContainText(/Ask the vault owner|Other devices may still be offline/);
        await empty.locator('summary').click();
        await openMeshFromExtensions(tablet);
        await expectMembers(tablet, ['iPhone', 'Laptop']);
        const received = await expandVaultDetails(tablet, 'Travel');
        await expect(received.locator('.vault-device-row')).toHaveCount(1);
        await button(phone, 'Review vault sharing').click();
        await expect(share).toHaveJSProperty('indeterminate', true);
        const review = phone.locator('.vault-review').filter({ hasText: 'Review sharing with Laptop' });
        await review.locator('summary').click();
        await expect(review.getByText(/Includes version history/)).toBeVisible();
        const choice = review.getByRole('checkbox');
        await expect(choice).not.toBeChecked();
        const grant = button(phone, 'Share selected with Laptop');
        await expect(grant).toBeDisabled();
        await choice.check();
        await grant.click();
        await expect(share).toBeChecked();
        await expect(review).toHaveCount(0);

        const laptopRow = received.locator('.vault-device-row').filter({ hasText: 'Laptop' });
        await expect(received.getByText('Mesh · 1 of 2 confirmed')).toBeVisible({ timeout: 30000 });
        await expect(laptopRow).toContainText('Waiting for vault confirmation');
        await expect(received.getByLabel('Sync Travel with Laptop')).toHaveCount(0);
        await backFromSyncPanel(tablet);
        await expect(summary).toHaveAttribute('title', 'Mesh · 1 of 2 confirmed');
        await receiveTravel(laptop);
        await expectBrowserReceipts(phone, ['iPad', 'Laptop'], 'Confirmed');
        await expect(summary).toHaveAttribute('title', 'Mesh · 2 of 2 confirmed', { timeout: 30000 });
        await openMeshFromExtensions(tablet);
        await expandVaultDetails(tablet, 'Travel');
        await expect(received.getByText('Mesh · 2 of 2 confirmed')).toBeVisible();
        await expect(received.getByLabel('Sync Travel with Laptop')).toHaveCount(0);
        await expect(laptopRow.getByText('Confirmed', { exact: true })).toBeVisible();
        const presence = laptopRow.locator('.vault-device-presence');
        await expect(presence).toHaveText('Online');
        await expect.poll(() => presence.evaluate(label => {
            const dot = getComputedStyle(label, '::before');
            const color = getComputedStyle(label).color;
            return parseFloat(dot.width) > 0 && dot.backgroundColor === color &&
                color !== getComputedStyle(label.parentElement!).color;
        })).toBe(true);
    } finally {
        stun.close();
        await Promise.all(contexts.map(context => context.close()));
    }
});

test('renaming a shared vault updates both the pending offer and the saved recipient copy', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    const stun = await startLoopbackStun();
    try {
        const { a: owner, b: recipient, openShared, confirmed } = await shareWithEmptyDevice(contexts, server, stun.url);
        async function nameField(page: Page) {
            await activateVaultUtility(page, 'Settings');
            await page.getByRole('tab', { name: 'Database', exact: true }).click();
            return page.getByLabel('Vault name', { exact: true });
        }
        async function rename(name: string) {
            await owner.bringToFront();
            await (await nameField(owner)).fill(name);
            await button(owner, 'Save database settings').click();
            await expect(owner.getByText('Saved in browser storage. Download KDBX to update your external copy.')).toBeVisible();
            await owner.locator('#settings-back').click();
            await expect(owner.locator('.side__vault-name')).toHaveText(name + '.kdbx');
        }
        await backFromSyncPanel(owner);
        const offer = recipient.locator('.vault-offer strong');
        await expect(offer).toHaveText('Travel');
        await rename('Team travel');
        await expect(offer).toHaveText('Team travel', { timeout: 30000 });
        await openShared.click();
        await recipient.locator('#password').fill(password);
        await recipient.locator('#unlock').click();
        await expect(row(recipient, 'Travel Maps')).toBeVisible();
        // A resize immediately after unlock must not leave both toolbars hidden.
        await recipient.setViewportSize({ width: 1200, height: 800 });
        await expect(button(recipient, 'Lock')).toBeVisible();
        await confirmed();
        await expect(recipient.locator('.side__vault-name')).toHaveText('Team travel.kdbx');

        await rename('Atlas');
        await expect(recipient.locator('.side__vault-name')).toHaveText('Atlas.kdbx', { timeout: 30000 });
        await confirmed();
        await openMeshFromExtensions(recipient);
        await selectMeshTab(recipient, 'Vaults');
        await expect(recipient.locator('.device-sync__vault h3')).toHaveAccessibleName('Atlas');
        const details = recipient.locator('.device-sync__vault h3 button');
        await expect(details.getByText(/^Atlas/)).toBeVisible();
        await expect(details).toHaveAccessibleDescription(/^Atlas Original owner · /);
        await expect(recipient.locator('.vault-offer')).toHaveCount(0);
        await backFromSyncPanel(recipient);
        await activateVaultUtility(recipient, 'Lock');
        await expect(recipient.locator('#password')).toBeVisible();
        await recipient.reload();
        await expect(recipient.locator('.vault-row__name')).toHaveText('Atlas.kdbx');
        await recipient.locator('#password').fill(password);
        await recipient.locator('#unlock').click();
        await expect(row(recipient, 'Travel Maps')).toBeVisible();
        await expect(await nameField(recipient)).toHaveValue('Atlas');
    } finally {
        stun.close();
        await Promise.all(contexts.map(context => context.close()));
    }
});

test('shared vault history preserves each editor, time and changed fields after an offline reopen', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    const stun = await startLoopbackStun();
    try {
        const { a: owner, b: phone, openShared, confirmed } = await shareWithEmptyDevice(contexts, server, stun.url);
        await backFromSyncPanel(owner);
        await openShared.click();
        await phone.locator('#password').fill(password);
        await phone.locator('#unlock').click();
        await expect(row(phone, 'Travel Maps')).toBeVisible();
        await confirmed();

        const username = 'history-example-user';
        const fieldValue = 'history-example-value';
        await phone.bringToFront();
        await row(phone, 'Travel Maps').click();
        await button(phone, 'Edit').click();
        const editor = phone.locator('.entry-editor');
        await editor.getByLabel('Title', { exact: true }).fill('Phone maps');
        await editor.getByLabel('Username', { exact: true }).fill(username);
        await editor.getByLabel('Password', { exact: true }).fill(fieldValue);
        const phoneStart = await phone.evaluate(() => Date.now());
        await editor.getByRole('button', { name: 'Save', exact: true }).click();
        await button(phone, 'Back').click();
        await expect(row(owner, 'Phone maps')).toBeVisible({ timeout: 30000 });
        await confirmed();
        const phoneEnd = await phone.evaluate(() => Date.now());

        await owner.bringToFront();
        const ownerStart = await owner.evaluate(() => Date.now());
        await edit(owner, 'Travel Transit', 'Laptop tickets');
        await expect(row(phone, 'Laptop tickets')).toBeVisible({ timeout: 30000 });
        await confirmed();
        const ownerEnd = await owner.evaluate(() => Date.now());

        async function history(page: Page) {
            await page.bringToFront();
            await openMeshFromExtensions(page);
            const panel = await expandVaultDetails(page, 'Travel');
            const timeline = panel.locator('details.vault-timeline');
            await timeline.locator(':scope > summary').click();
            const versions = timeline.locator('.vault-timeline__version');
            const times: number[] = [];
            for (const [index, change] of [
                { author: 'Laptop', page: owner, title: 'Laptop tickets', start: ownerStart, end: ownerEnd },
                { author: 'Phone', page: phone, title: 'Phone maps', start: phoneStart, end: phoneEnd }
            ].entries()) {
                const version = versions.nth(index);
                const author = version.locator('.vault-timeline__author');
                await expect(author).toContainText(change.page === page ? /This device|This browser/ : change.author);
                const time = version.locator('time[datetime]');
                await expect(time).toBeVisible();
                const timestamp = Date.parse(await time.getAttribute('datetime') ?? '');
                expect(timestamp).toBeGreaterThanOrEqual(change.start);
                expect(timestamp).toBeLessThanOrEqual(change.end);
                times.push(timestamp);

                await version.locator('.vault-timeline__compare').click();
                const changes = version.locator('.vault-timeline__changes');
                await expect(changes).toContainText(change.title, { timeout: 30000 });
                if (change.page === phone) {
                    await expect(changes).toContainText('Username');
                    await expect(changes).toContainText('Password');
                }
                const markup = await timeline.innerHTML();
                expect(markup).not.toContain(username);
                expect(markup).not.toContain(fieldValue);
                expect(await timeline.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
            }
            if (page === owner) await timeline.screenshot({ path: test.info().outputPath('mesh-history.png') });
            return times;
        }
        const timestamps = await history(phone);
        expect(await history(owner)).toEqual(timestamps);
        await phone.close();
        await backFromSyncPanel(owner);
        await activateVaultUtility(owner, 'Lock');
        await expect(owner.locator('#password')).toBeVisible();
        await expect(owner.locator('.vault-timeline')).toHaveCount(0);
        await owner.reload();
        await owner.locator('#password').fill(password);
        await owner.locator('#unlock').click();
        await expect(row(owner, 'Phone maps')).toBeVisible();
        expect(await history(owner)).toEqual(timestamps);
    } finally {
        stun.close();
        await Promise.all(contexts.map(context => context.close()));
    }
});

test('shared vault history arrives with a new full share without a separate invitation or toggle', async ({ browser, baseURL }) => {
    test.setTimeout(120000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    const stun = await startLoopbackStun();
    try {
        const { a: owner, b: phone, openShared, confirmed } = await shareWithEmptyDevice(contexts, server, stun.url);
        const historyToggle = (page: Page) => vaultPanel(page, 'Travel').getByRole('checkbox', {
            name: 'Also share version history', exact: true
        });
        await expect(historyToggle(owner)).toHaveCount(0);
        await expect(shareAll(owner)).toHaveAccessibleDescription(historyWarning);

        // Both changes predate the first download. The current item alone
        // cannot prove that the intermediate version was transferred.
        await owner.bringToFront();
        await backFromSyncPanel(owner);
        const previous = 'synthetic-prior-password';
        await edit(owner, 'Travel Maps', 'Weekday maps', false, previous);
        await edit(owner, 'Weekday maps', 'Weekend maps', false, 'synthetic-current-password');
        await phone.bringToFront();
        await openShared.click();
        await phone.locator('#password').fill(password);
        await phone.locator('#unlock').click();
        await expect(row(phone, 'Weekend maps')).toBeVisible();
        await confirmed();
        await openMeshFromExtensions(phone);
        const received = await expandVaultDetails(phone, 'Travel');
        await expect(historyToggle(phone)).toHaveCount(0);
        const timeline = received.locator('details.vault-timeline');
        const summary = timeline.locator(':scope > summary');
        const edits = timeline.locator('.vault-timeline__version').filter({ has: phone.locator('.vault-timeline__compare') });
        await expect(summary).toBeVisible({ timeout: 30000 });
        if (!await timeline.evaluate((el: HTMLDetailsElement) => el.open)) await summary.click();
        await expect(edits).toHaveCount(2, { timeout: 30000 });
        for (const [index, title] of ['Weekend maps', 'Weekday maps'].entries()) {
            const version = edits.nth(index);
            await expect(version.locator('.vault-timeline__author')).toContainText('Laptop');
            await version.locator('.vault-timeline__compare').click();
            await expect(version.locator('.vault-timeline__changes')).toContainText(title, { timeout: 30000 });
            await expect(version.locator('.vault-timeline__changes')).toContainText('Password');
            const markup = await timeline.innerHTML();
            expect(markup).not.toContain(previous);
            expect(markup).not.toContain('synthetic-current-password');
        }
        await expect(historyToggle(phone)).toHaveCount(0);

        // The original grant and disclosure must survive a fresh page.
        await owner.bringToFront();
        await activateVaultUtility(owner, 'Lock');
        await expect(owner.locator('#password')).toBeVisible();
        await owner.reload();
        await owner.locator('#password').fill(password);
        await owner.locator('#unlock').click();
        await expect(row(owner, 'Weekend maps')).toBeVisible();
        await openMeshFromExtensions(owner);
        await expandVaultDetails(owner, 'Travel');
        await expect(historyToggle(owner)).toHaveCount(0);
        await expect(shareAll(owner)).toBeChecked();
        await expect(shareAll(owner)).toHaveAccessibleDescription(historyWarning);
        await phone.bringToFront();
        await backFromSyncPanel(phone);
        await expect(row(phone, 'Weekend maps')).toBeVisible();
    } finally {
        stun.close();
        await Promise.all(contexts.map(context => context.close()));
    }
});

test('withdrawing an unopened share removes the offer and stops owner sync', async ({ browser, baseURL }) => {
    test.setTimeout(100000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const { a, b, share, openShared } = await shareWithEmptyDevice(contexts, server);
        await share.click();
        await expect(share).not.toBeChecked();
        await expect(a.getByText('Shared with Phone', { exact: true })).toHaveCount(0);
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await expect(b.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await expect(openShared).toHaveCount(0);
        await share.click();
        await expect(openShared).toBeVisible({ timeout: 30000 });
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('first sync includes owner changes made while the shared copy waits for unlock', { tag: '@first-sync' }, async ({ browser, baseURL, playwright }) => {
    test.setTimeout(120_000 + (test.info().project.metadata.webkitReceiver ? crossBrowserExtraMs : 0));
    const server = relay();
    const phone = test.info().project.metadata.webkitReceiver ? await playwright.webkit.launch() : undefined;
    const contexts: BrowserContext[] = [];
    const { turnTransport: transport, expectDirect, staticBuild } = test.info().project.metadata;
    const expectedPath = expectDirect ? 'direct' : 'relay';
    let unexpectedRequests = 0;
    let turn: Awaited<ReturnType<typeof startLoopbackTurn>> | undefined;
    let stun: Awaited<ReturnType<typeof startLoopbackStun>> | undefined;
    try {
        if (transport) turn = await startLoopbackTurn(transport);
        if (phone) stun = await startLoopbackStun();
        contexts.push(await browser.newContext({ baseURL, serviceWorkers: 'block' }));
        contexts.push(await (phone ?? browser).newContext({
            ...(phone ? playwright.devices['iPhone 13'] : {}),
            baseURL, serviceWorkers: 'block'
        }));
        if (staticBuild) {
            // Discovery uses the isolated WebSocket fixture. Static builds must
            // finish the whole journey without an external HTTP or API call.
            for (const context of contexts) context.on('request', request => {
                const url = new URL(request.url());
                if (url.protocol === 'http:' || url.protocol === 'https:') {
                    if (url.origin !== baseURL || url.pathname.startsWith('/api/')) unexpectedRequests++;
                }
            });
        }
        const { a, b, openShared, confirmed } = await shareWithEmptyDevice(contexts, server, stun?.url, turn);
        await openShared.click();
        await expect(b.locator('#password')).toBeVisible();
        // The recipient has the encrypted copy but has not opened it yet.
        await backFromSyncPanel(a);
        await edit(a, 'Travel Transit', 'Laptop tickets');
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(row(b, 'Laptop tickets')).toBeVisible({ timeout: 30000 });
        await confirmed();
        await edit(b, 'Travel Maps', 'Phone maps', true);
        await expect(row(a, 'Phone maps')).toBeVisible({ timeout: 30000 });
        await expect(row(a, 'Laptop tickets')).toBeVisible();
        await confirmed();
        if (turn) {
            await Promise.all([a, b].map(p => expectTestPath(p, expectedPath)));
            await contexts[1].setOffline(true);
            await expect(vaultSummary(b)).toHaveAttribute('title', 'Mesh · Waiting for device');
            await edit(a, 'Laptop tickets', 'Weekend tickets');
            await expect(row(b, 'Laptop tickets')).toBeVisible();
            await contexts[1].setOffline(false);
            await expect(row(b, 'Weekend tickets')).toBeVisible({ timeout: 30000 });
            await confirmed();
            await Promise.all([a, b].map(p => expectTestPath(p, expectedPath)));
        }
        await expect(vaultSummary(b)).toBeVisible();
        await button(b, 'Browse vault').click();
        await expect(b.locator('.side__vault .vault-sync-indicator')).toBeVisible();
        await button(b, 'Browse vault').click();
        if (phone) {
            // Lose the live session on both ends. The saved row must be
            // available on the phone before the original peer even starts.
            await a.goto('about:blank');
            await b.reload();
            async function unlockSaved(page: Page) {
                await page.locator('#password').fill(password);
                await page.locator('#unlock').click();
                await expect(row(page, 'Phone maps')).toBeVisible();
            }
            await unlockSaved(b);
            await openMeshFromExtensions(b);
            await expandMembers(b);
            const paired = b.getByRole('region', { name: 'Mesh members' });
            await expect(paired.getByText('Laptop', { exact: true })).toBeVisible();
            await expect(paired).toContainText('0 of 1 online');
            await visitApp(a);
            await unlockSaved(a);
            await expect(paired).toContainText('1 of 1 online', { timeout: 45_000 });
            await backFromSyncPanel(b);
            await confirmed();
        }
        if (turn) {
            await openMeshFromExtensions(a);
            await selectMeshTab(a, 'Settings');
            const status = a.locator('.device-sync__turn-status');
            await expect(a.locator('details.device-sync__network')).not.toHaveAttribute('open');
            await expect(status).toContainText('Custom TURN allowed until');
            await expect(status).toContainText(expectDirect ? 'Connected directly' : 'Using TURN');
            if (expectDirect) await expect(status).not.toContainText('Using TURN');
            await button(a, 'Stop TURN').click();
            await expect(status).toHaveCount(0);
            await expect.poll(() => a.evaluate(() => window.selectedTestPath?.())).not.toBe('relay');
        } else if (test.info().project.metadata.localHtml) {
            await openMeshFromExtensions(a);
            await selectMeshTab(a, 'Settings');
            await a.getByText('Network diagnostics', { exact: true }).click();
            await expect(a.locator('.device-sync__diagnostics')).toContainText('Connected directly');
            await expect(a.locator('.device-sync__turn-status')).toHaveCount(0);
        }
        if (staticBuild) {
            expect(unexpectedRequests).toBe(0);
            expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
        }
    } finally {
        stun?.close();
        try {
            await Promise.all(contexts.map(context => context.close()));
        } finally {
            await Promise.all([phone?.close(), turn?.close()]);
        }
    }
});

// Isolated WebKit profiles cannot always resolve each other's mDNS candidates.
// Keep the local responder alive through reloads and third-device invitations.
const cleanupTest = test.extend<{ localStun: string }>({
    localStun: async ({ browserName }, use) => {
        if (browserName !== 'webkit') return use('');
        const stun = await startLoopbackStun();
        try { await use(stun.url); }
        finally { stun.close(); }
    }
});

for (const installed of [true, false]) for (const action of ['confirm from top', 'confirm from bottom', 'back from bottom']) {
    test(`${installed ? 'installed phone' : 'phone tab'} can tap after scrolling the invitation: ${action}`,
        { tag: '@mesh-issuer' }, async ({ browser, browserName, baseURL }) => {
        const confirm = action !== 'back from bottom';
        const server = relay();
        const stun = await startLoopbackStun();
        const issuer = await browser.newContext({ baseURL, serviceWorkers: 'block', hasTouch: true,
            isMobile: browserName !== 'firefox', viewport: { width: 390, height: 844 } });
        const scanner = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        try {
            if (installed) await issuer.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
            const [phone, other] = await Promise.all([issuer, scanner].map(async (context, i) => {
                await server.install(context);
                const page = await context.newPage();
                await page.goto('/next.html');
                await configure(page, i ? 'Laptop' : 'Phone', true, stun.url);
                await selectMeshTab(page, 'Devices');
                return page;
            }));
            expect(await phone.locator('html').evaluate(el => el.hasAttribute('data-standalone'))).toBe(installed);
            await createNetwork(phone);
            await meshSetup(phone).invite(true);
            const buffer = await phone.locator('.device-sync img').screenshot();
            await phone.setViewportSize({ width: 375, height: 430 });
            await button(phone, 'Download invitation').scrollIntoViewIfNeeded();
            if (action === 'confirm from top') await phone.getByLabel('Enable device sync').scrollIntoViewIfNeeded();
            await meshSetup(other).join.click();
            await meshSetup(other).picker.setInputFiles({ name: 'invite.png', mimeType: 'image/png', buffer });
            const code = phone.locator('.device-sync__code');
            await expect(code).toBeVisible({ timeout: 20000 });
            await expect(other.locator('.device-sync__code')).toHaveText((await code.innerText()).trim());
            // A locator click would scroll or retry for us, masking a displaced tap target.
            const accept = button(phone, 'Codes match. Connect');
            const back = button(phone, 'Back');
            await expect(phone.getByLabel('Enable device sync')).toBeDisabled();
            await visibleCenter(code);
            await visibleCenter(confirm ? back : accept);
            await tapVisibleCenter(confirm ? accept : back);
            if (confirm) {
                await expect(phone.getByText('Waiting for the other device to confirm…')).toBeVisible();
                for (const page of [phone, other]) await expect(page.locator('.device-sync__peer')).toHaveCount(0);
                await meshSetup(other).confirm.click();
                await expect(phone.locator('.device-sync__peer')).toHaveCount(1, { timeout: 15000 });
                await expect(other.locator('.device-sync__peer')).toHaveCount(1);
            } else {
                await button(phone, 'Set up Mesh').tap();
                await expect(phone.locator('.device-sync__peer, .device-sync__code, .device-sync img')).toHaveCount(0);
                await expect(meshSetup(phone).add).toBeEnabled();
            }
            await expect(phone.getByLabel('Enable device sync')).toBeEnabled();
            await expect(phone.getByLabel('Enable device sync')).toBeChecked();
            expect(await phone.evaluate(() => [scrollX, scrollY, document.getElementById('root')!.scrollTop])).toEqual([0, 0, 0]);
        } finally {
            stun.close();
            await Promise.all([issuer.close(), scanner.close()]);
        }
    });
}

cleanupTest('locked apps can decline and retry network ownership without losing local device names',
    { tag: '@mesh-ownership' }, async ({ browser, baseURL, localStun }) => {
    test.setTimeout(120000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await open(page, await vault(i ? 'Work' : 'Travel'));
            await configure(page, i ? 'Phone' : 'Laptop', false, localStun);
            return page;
        }));
        const [laptop, phone] = pages;
        await pair(laptop, phone);
        const alias = 'Office phone';
        await button(laptop, 'Rename Phone').click();
        await laptop.getByLabel('Device name', { exact: true }).fill(alias);
        await button(laptop, 'Save name').click();
        await expect(button(laptop, 'Rename ' + alias)).toBeVisible();
        await Promise.all(pages.map(async page => {
            await backFromSyncPanel(page);
            await activateVaultUtility(page, 'Lock');
            await expect(page.locator('#password')).toBeVisible();
            await button(page, 'Mesh').click();
        }));

        const notice = (page: Page) => page.getByRole('region', { name: 'Network ownership', exact: true });
        const ownerLabel = (page: Page) => page.locator('.device-sync__role strong');
        async function checkRoles(owner: Page) {
            await Promise.all(pages.map(async page => {
                const peer = page === laptop ? alias : 'Laptop';
                await expect(ownerLabel(page)).toHaveText(page === owner ? 'This device' : peer);
                await expandDeviceOptions(page, peer);
                await expect(button(page, 'Rename ' + peer)).toBeVisible();
                if (page === owner) {
                    await expect(meshSetup(page).add).toBeVisible();
                    await expect(button(page, 'Remove device')).toBeVisible();
                    await expect(button(page, 'Transfer ownership to ' + peer)).toHaveCount(0);
                    await selectMeshTab(page, 'Settings');
                    // This action only appears after both live sessions negotiate ownerTransfer.
                    await expect(button(page, 'Transfer ownership to ' + peer)).toBeVisible({ timeout: 30000 });
                    await selectMeshTab(page, 'Devices');
                } else {
                    await expectMemberInvite(page);
                    await expect(page.getByRole('button', {
                        name: /^(Remove device$|Transfer ownership to )/, includeHidden: true
                    })).toHaveCount(0);
                }
            }));
        }
        async function offer() {
            await checkRoles(laptop);
            await selectMeshTab(laptop, 'Settings');
            await button(laptop, 'Transfer ownership to ' + alias).click();
            await button(laptop, 'Send offer').click();
            await selectMeshTab(laptop, 'Devices');
            await expect(notice(laptop)).toContainText('Waiting for Office phone to accept ownership.');
            await expect(notice(phone).getByRole('alert')).toContainText('Laptop wants this device to become the network owner.');
            await expect(ownerLabel(laptop)).toHaveText('This device');
        }
        async function dismissBoth(outcome: string) {
            await Promise.all(pages.map(async page => {
                const panel = notice(page);
                await expect(panel.getByRole('status')).toHaveText(outcome, { timeout: 30000 });
                await panel.getByRole('button', { name: 'Dismiss', exact: true }).click();
                await expect(panel).toBeHidden();
            }));
        }

        await offer();
        await notice(phone).getByRole('button', { name: 'Decline' }).click();
        await dismissBoth('Ownership transfer declined.');
        await offer();
        await notice(phone).getByRole('button', { name: 'Accept ownership' }).click();
        await dismissBoth('Network ownership transferred.');
        await expect(ownerLabel(laptop)).toHaveText(alias);
        await expect(ownerLabel(phone)).toHaveText('This device');
        await Promise.all(pages.map(async page => {
            await page.reload();
            await button(page, 'Mesh').click();
        }));
        await checkRoles(phone);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

cleanupTest('empty device can open a shared vault and sync with its owner but cannot forward it', { tag: '@mesh-cleanup' }, async ({ browser, baseURL, localStun }) => {
    test.setTimeout(210000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const { a, b, share, openShared, confirmed } = await shareWithEmptyDevice(contexts, server, localStun);
        const syncWithLaptop = b.getByRole('checkbox', { name: 'Sync Travel with Laptop', exact: true });
        const reverse = shareAll(b);
        const alreadyHere = async () => {
            const owner = await expectBrowserReceipts(a, ['Phone'], 'Confirmed');
            await expect(owner.locator('details.vault-links')).toHaveCount(0);
            const received = await expectBrowserReceipts(b, ['Laptop'], 'Confirmed');
            await expect(received.locator('details.vault-links')).toHaveJSProperty('open', false);
            await linkCopies(b);
            await expect(received.getByText('Confirmed', { exact: true })).toHaveCount(1);
            await expect(share).toBeChecked();
            await expect(a.getByText('Shared with Phone', { exact: true })).toBeVisible();
            await expect(a.getByRole('region', { name: 'Travel', exact: true })).toHaveAttribute('data-share', 'out');
            await expect(b.getByRole('region', { name: 'Travel', exact: true })).toHaveAttribute('data-share', 'in');
            await expect(checkbox(a, 'Travel')).toHaveCount(0);
            await expect(b.getByText(/Already here/)).toBeVisible({ timeout: 30000 });
            await expect(openShared).toHaveCount(0);
            await expect(vaultPanel(b, 'Travel').locator('.vault-owner')).toHaveText('Original owner · Laptop');
            await expect(reverse).toHaveCount(0);
        };
        const back = () => Promise.all([a, b].map(backFromSyncPanel));
        const reloadPhone = async () => {
            await activateVaultUtility(b, 'Lock');
            await expect(b.locator('#password')).toBeVisible();
            await b.reload();
            await b.locator('#password').fill(password);
            await b.locator('#unlock').click();
            await expect(row(b, 'Phone maps')).toBeVisible();
            await expectSharingDirection(b, 'Received');
        };
        await openShared.click();
        await expect(b.locator('#password')).toBeVisible();
        await expect(b.getByText('Unlock to save this vault and sync changes with its owner.')).toBeVisible();
        await expect(button(a, 'Send encrypted copy')).toHaveCount(0);
        await b.locator('#password').fill('not-the-password');
        await b.locator('#unlock').click();
        await expect(b.locator('#unlock-error')).toBeVisible();
        await expect(b.locator('.vault-row')).toHaveCount(0);
        await expect(a.getByText('1 selected · 0 synced before · 0 confirmed this version')).toBeVisible();
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(row(b, 'Travel Maps')).toBeVisible();
        await b.setViewportSize({ width: 1200, height: 800 });
        await expect(b.locator('#sync-state')).toHaveText(/Saved in browser|Up to date/);

        // Sharing and a successful unlock are the only consent needed for a new copy.
        await expect(vaultSummary(b)).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await openMeshFromExtensions(b);
        await alreadyHere();
        await expect(syncWithLaptop).toBeChecked();
        await expect(syncWithLaptop).toBeEnabled();
        await back();
        await confirmed();
        await expectSharingDirection(a, 'Shared');
        await expectSharingDirection(b, 'Received');
        await edit(b, 'Travel Maps', 'Phone maps');
        await expect(row(a, 'Phone maps')).toBeVisible({ timeout: 30000 });
        await confirmed();
        await reloadPhone();
        await confirmed();
        await Promise.all([a, b].map(openMeshFromExtensions));
        await alreadyHere();
        await expect(syncWithLaptop).toBeChecked();

        // A withdrawal moves only the received copy out of the regular vault list.
        const cleanup = b.getByRole('region', { name: 'Local copies', exact: true });
        const copy = cleanup.getByRole('article').filter({ hasText: 'Travel' });
        const download = copy.getByRole('button', { name: 'Download backup', exact: true });
        const remove = copy.getByRole('button', { name: 'Delete local copy', exact: true });
        await share.click();
        await expect(b.locator('.device-sync-notice')).toContainText('Laptop stopped syncing Travel.', { timeout: 30000 });
        await expect(share).not.toBeChecked();
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await expect(copy).toContainText('Sharing stopped');
        await expect(copy).toContainText('Original owner · Laptop');
        await expect(copy).toContainText('Save and close this vault before deleting it.');
        await expect(download).toBeEnabled();
        await expect(remove).toBeDisabled();
        await expect(vaultPanel(b, 'Travel')).toHaveCount(0);
        await expect(syncWithLaptop).toHaveCount(0);
        const offers = b.locator('details.vault-offers');
        await expect(offers.getByText('No other vaults available.')).toBeVisible({ timeout: 30000 });
        await expect(offers.locator('.vault-offer')).toHaveCount(0);
        await expect(reverse).toHaveCount(0);
        await back();
        await expect(vaultSummary(a)).toHaveCount(0);
        await expect(b.locator('.list__vault .vault-share')).toHaveText('Sharing stopped');
        await expect(vaultSummary(b)).toHaveCount(0);
        await edit(a, 'Travel Transit', 'Laptop tickets');
        await expect(row(b, 'Travel Transit')).toBeVisible();
        await activateVaultUtility(b, 'Lock');
        const shortcut = button(b, 'Mesh · Local copies (1)');
        await expect(shortcut).toBeVisible();
        await b.reload();
        await expect(shortcut).toBeVisible();
        await expect(b.locator('.vault-row')).toContainText('Local copy · Sharing stopped');
        await expect(b.locator('.vault-row__remove')).toHaveCount(0);
        await shortcut.click();
        await selectMeshTab(b, 'Vaults');
        await expect(remove).toBeEnabled();
        await expectMembers(b, ['Laptop']);

        // A new offer cannot reactivate the withdrawn copy, even after a reload.
        await selectMeshTab(b, 'Vaults');
        await openMeshFromExtensions(a);
        await expandVaultDetails(a, 'Travel');
        await share.click();
        await expect(share).toBeChecked();
        await expect(a.getByText('Shared with Phone', { exact: true })).toBeVisible();
        await expect(a.getByText('1 selected · 1 synced before · 0 confirmed this version')).toBeVisible();
        const offer = b.locator('.vault-offer');
        await expect(offer).toContainText('Original owner · Laptop', { timeout: 30000 });
        await expect(offer).toContainText('A local copy already exists. Review it under Local copies before opening this offer.');
        await expect(openShared).toHaveCount(0);
        await expect(copy).toContainText('Sharing stopped');
        await expect(vaultPanel(b, 'Travel')).toHaveCount(0);

        async function deleteCopy(accept: boolean) {
            const [message] = await Promise.all([
                b.waitForEvent('dialog').then(async dialog => {
                    if (accept) await dialog.accept();
                    else await dialog.dismiss();
                    return dialog.message();
                }),
                remove.click()
            ]);
            expect(message).toContain('Travel');
            expect(message).toContain('Delete this local copy and its history?');
        }
        await deleteCopy(false);
        await expect(remove).toBeEnabled();
        await expect(openShared).toHaveCount(0);
        const [backup] = await Promise.all([b.waitForEvent('download'), download.click()]);
        const saved = await kdbx.Kdbx.load(Uint8Array.from(await readFile(await backup.path())).buffer,
            new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
        expect(saved.getDefaultGroup().entries.map(entry => entry.fields.get('Title')).sort())
            .toEqual(['Phone maps', 'Travel Transit']);
        await deleteCopy(true);
        await expect(cleanup).toHaveCount(0);
        await expect(openShared).toBeVisible({ timeout: 30000 });
        await expectMembers(b, ['Laptop']);
        await expectMembers(a, ['Phone']);
        await selectMeshTab(a, 'Vaults');
        await expect(share).toBeChecked();
        await backFromSyncPanel(a);
        await expect(row(a, 'Phone maps')).toBeVisible();
        await expect(row(a, 'Laptop tickets')).toBeVisible();

        // The member must fetch and open the new copy explicitly.
        await selectMeshTab(b, 'Vaults');
        await openShared.click();
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(row(b, 'Laptop tickets')).toBeVisible();
        await expect(row(b, 'Phone maps')).toBeVisible();
        await expectSharingDirection(b, 'Received');
        await confirmed();

        // Pairing a third device grants no rights over someone else's vault.
        const third = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        contexts.push(third);
        await server.install(third);
        const tablet = await third.newPage();
        await tablet.goto('/next.html');
        await configure(tablet, 'Tablet', true, localStun);
        await openMeshFromExtensions(a);
        await inviteMember(a, tablet);
        await backFromSyncPanel(a);
        await openMeshFromExtensions(b);
        await expectMemberControls(b);
        await expectMembers(b, ['Laptop', 'Tablet']);
        await selectMeshTab(tablet, 'Vaults');
        await expect(tablet.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await linkCopies(b);
        await expect(reverse).toHaveCount(0);
        await expect(b.getByRole('checkbox', { name: 'Sync Travel with Tablet' })).toHaveCount(0);
        await expect(syncWithLaptop).toBeChecked();
        await expect(b.getByText('1 selected · 1 synced before · 1 confirmed this version')).toBeVisible({ timeout: 30000 });

        // The recipient can also stop sync without losing the received vault.
        await syncWithLaptop.click();
        await linkCopies(b);
        await expect(syncWithLaptop).not.toBeChecked();
        await expect(a.locator('.vault-p2p')).toHaveCount(0, { timeout: 30000 });
        await backFromSyncPanel(b);
        await expect(b.locator('.vault-share')).toHaveText('Received');
        await expect(row(b, 'Laptop tickets')).toBeVisible();
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

cleanupTest('only the owner can dissolve a network and the original vault survives', { tag: '@mesh-cleanup' }, async ({ browser, baseURL, localStun }) => {
    test.setTimeout(105000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const { a: owner, b: phone, share, openShared } = await shareWithEmptyDevice(contexts, server, localStun);
        const dissolve = button(owner, 'Dissolve network');
        const review = owner.getByRole('region', { name: 'Dissolve network', exact: true });
        const confirm = review.getByRole('button', { name: 'Confirm and dissolve', exact: true });
        await selectMeshTab(owner, 'Settings');
        await selectMeshTab(phone, 'Settings');
        await expect(button(phone, 'Dissolve network')).toHaveCount(0);
        await expect(button(owner, 'Leave network')).toHaveCount(0);
        await dissolve.click();
        await expect(confirm).toBeEnabled();
        await expect(review.locator('.device-sync__leave-vault')).toHaveCount(0);
        await review.getByRole('button', { name: 'Cancel', exact: true }).click();
        await selectMeshTab(owner, 'Vaults');
        await expect(share).toBeChecked();
        await selectMeshTab(phone, 'Vaults');
        await expect(openShared).toBeVisible();
        await expectMembers(owner, ['Phone']);
        await selectMeshTab(owner, 'Settings');
        await dissolve.click();
        await confirm.click();
        await selectMeshTab(owner, 'Devices');
        await expect(owner.getByText('No other devices in this browser profile.')).toBeVisible();
        await expect(meshSetup(owner).join).toBeVisible();
        await selectMeshTab(owner, 'Vaults');
        await expect(vaultPanel(owner, 'Travel')).toBeVisible();
        const finish = button(phone, 'Finish leaving');
        await expect(finish).toBeVisible({ timeout: 35000 });
        await expect(openShared).toHaveCount(0);
        await finish.click();
        await selectMeshTab(phone, 'Devices');
        await expect(meshSetup(phone).join).toBeVisible();
        await owner.reload();
        await owner.locator('#password').fill(password);
        await owner.locator('#unlock').click();
        await expect(row(owner, 'Travel Maps')).toBeVisible();
        await expect(owner.locator('.vault-share, .vault-p2p')).toHaveCount(0);
        await openMeshFromExtensions(owner);
        await expect(button(owner, 'Create network')).toBeVisible();
        await expect(owner.locator('.device-sync__peer')).toHaveCount(0);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('either peer can share, and unrelated vaults with the same name stay separate', async ({ browser, baseURL }) => {
    test.setTimeout(105000);
    const server = relay();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, await vault('Travel'));
            if (i) await edit(p, 'Travel Maps', 'Phone maps');
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        // Hold the first catalog negotiation while the user shares a vault.
        // Replacing this connection discards the other device's ICE candidates.
        await pair(a, b, () => b.evaluate(() => {
            const prototype = RTCPeerConnection.prototype;
            const original: (description: RTCSessionDescriptionInit) => Promise<void> = prototype.setRemoteDescription;
            prototype.setRemoteDescription = async function (description) {
                prototype.setRemoteDescription = original;
                document.body.dataset.negotiating = 'true';
                await new Promise<void>(resolve => window.addEventListener('resume-ice', () => resolve(), { once: true }));
                document.body.dataset.resumed = this.signalingState === 'closed' ? 'closed' : 'active';
                return original.call(this, description);
            };
        }));
        await expect(b.locator('body')).toHaveAttribute('data-negotiating', 'true', { timeout: 20000 });
        await expandVaultDetails(b, 'Travel');
        const share = shareAll(b);
        await share.click();
        await expect(share).toBeChecked();
        await b.evaluate(() => { window.dispatchEvent(new Event('resume-ice')); });
        await expect(b.locator('body')).toHaveAttribute('data-resumed', 'active');
        await selectMeshTab(a, 'Vaults');
        const openShared = button(a, 'Open shared vault');
        await expect(openShared).toBeVisible({ timeout: 30000 });
        await expect(checkbox(b, 'Travel')).toHaveCount(0);
        await expect(button(b, 'Open shared vault')).toHaveCount(0);
        await openShared.click();
        await expect(button(b, 'Send encrypted copy')).toHaveCount(0);
        const dialog = a.locator('.multi-vault-open');
        await expect(dialog.getByText(/Travel \(2\)/).first()).toBeVisible();
        // Cancelling after delivery must leave the offer reclaimable without
        // refreshing the app, re-pairing or toggling the owner's permission.
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await openMeshFromExtensions(a);
        await selectMeshTab(a, 'Vaults');
        await expect(openShared).toBeVisible({ timeout: 30000 });
        await openShared.click();
        await expect(dialog.getByText(/Travel \(2\)/).first()).toBeVisible();
        await dialog.locator('#password').fill(password);
        await dialog.locator('#unlock').click();
        const cards = a.locator('.open-vaults__item');
        const received = cards.filter({ has: a.getByText('Travel (2).kdbx', { exact: true }) });
        const original = cards.filter({ has: a.getByText('Travel.kdbx', { exact: true }) });
        await expect(cards).toHaveCount(2);
        await received.locator('.open-vaults__select').click();
        await expect(row(a, 'Phone maps')).toBeVisible();
        await expect(received.locator('.vault-sync-indicator')).toHaveAttribute('data-status', 'confirmed', { timeout: 30000 });
        await expect(vaultSummary(a)).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed');
        await expect(vaultSummary(a).locator('.vault-p2p__editors')).toHaveText('Mesh 1/1');
        await expectSharingDirection(a, 'Received');
        await original.locator('.open-vaults__select').click();
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await expect(row(a, 'Phone maps')).toHaveCount(0);
        await expect(original.locator('.vault-sync-indicator')).toHaveCount(0);
        await expect(vaultSummary(a)).toHaveCount(0);
        await expect(received.locator('.vault-sync-indicator')).toHaveAttribute('data-status', 'confirmed');
        await vaultPicker(a).click();
        const choices = vaultChoices(a);
        await expect(choices.filter({ hasText: 'Travel.kdbx' }).locator('.vault-sync-indicator')).toHaveCount(0);
        await expect(choices.filter({ hasText: 'Travel (2).kdbx' }).locator('.vault-sync-indicator'))
            .toHaveAttribute('data-status', 'confirmed');
        await a.keyboard.press('Escape');
        await expect(vaultPicker(a)).toHaveAttribute('aria-expanded', 'false');
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await openMeshFromExtensions(a);
        await linkCopies(a);
        await expect(shareAll(a)).toBeVisible();
        await expect(shareAll(a, 'Travel (2)')).toHaveCount(0);
        await linkCopies(a, 'Travel (2)');
        await expect(a.getByRole('checkbox', { name: 'Sync Travel with Phone' })).not.toBeChecked();
        await expect(a.getByRole('checkbox', { name: 'Sync Travel (2) with Phone' })).toBeChecked();
        await backFromSyncPanel(a);
        await activateVaultUtility(a, 'Lock');
        await expect(a.locator('#password')).toBeVisible();
        await expect(button(a, 'Set up Mesh')).toBeVisible();
        await button(a, 'Extensions').click();
        await button(a, 'Mesh').click();
        await expandMembers(a);
        const names = a.locator('.device-sync__member-name strong');
        await expect(names).toHaveText(['Phone']);
        const unlock = a.getByRole('button', { name: 'Unlock a saved vault', includeHidden: true, exact: true });
        await expect(unlock).toHaveCount(0);
        await expect(a.locator('.device-sync__vault')).toHaveCount(0);
        const fresh = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        contexts.push(fresh);
        await server.install(fresh);
        const c = await fresh.newPage();
        await c.goto('/next.html');
        await configure(c, 'Tablet', true);
        await inviteMember(a, c, { viaFile: true });
        await expect(names).toHaveText(['Phone', 'Tablet']);
        await selectMeshTab(c, 'Vaults');
        await expect(c.getByText('No vaults shared yet.')).toBeVisible({ timeout: 30000 });
        await expect(c.locator('.device-sync')).not.toContainText('Travel');

        // Both original and new pairings survive a reload before either vault opens.
        await a.reload();
        await button(a, 'Set up Mesh').click();
        await expandMembers(a);
        await expect(names).toHaveText(['Phone', 'Tablet']);
        await expect(a.locator('.device-sync__vault')).toHaveCount(0);
        await expect(unlock).toHaveCount(0);
        await a.reload();
        await a.locator('[data-vault="Travel"]').click();
        await a.locator('#password').fill(password);
        await a.locator('#unlock').click();
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await openMeshFromExtensions(a);
        await expandMembers(a);
        await expect(a.locator('.device-sync__peer')).toHaveCount(2);
        await expect(a.locator('.device-sync__peer').filter({ hasText: 'Tablet' })).toBeVisible();
        await expect(a.locator('.device-sync__peer').filter({ hasText: 'Phone' })).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('offline vault removal and unpair notify the peer without deleting other copies', async ({ browser, baseURL }) => {
    test.setTimeout(150000);
    const server = relay();
    const [travel, work] = await Promise.all([vault('Travel'), vault('Work')]);
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const [a, b] = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const p = await context.newPage();
            await p.goto('/next.html');
            await open(p, travel);
            await activateVaultUtility(p, 'Open another vault');
            await open(p, work);
            await configure(p, i ? 'Phone' : 'Laptop');
            return p;
        }));
        const pending = () => b.evaluate(() => new Promise<number>((resolve, reject) => {
            const request = indexedDB.open('FilesCache');
            request.onupgradeneeded = () => request.transaction!.abort();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const keys = db.transaction('files').objectStore('files').getAllKeys();
                keys.onsuccess = () => {
                    db.close();
                    resolve(keys.result.filter(k => Array.isArray(k) && k[0] === 'device-sync-removal').length);
                };
                keys.onerror = () => reject(keys.error);
            };
        }));
        // Phone owns this network and can remove Laptop even while it is offline.
        await pair(b, a);
        await expandVaultDetails(b, 'Travel');
        const share = shareAll(b);
        await share.click();
        await expect(share).toBeChecked();
        // Laptop imported this copy separately. Seeing Phone's offer doesn't opt Laptop in.
        await expandVaultDetails(a, 'Travel');
        await expect(a.getByText(/Already here/)).toBeVisible({ timeout: 30000 });
        await expect(button(a, 'Open shared vault')).toHaveCount(0);
        await expect(checkbox(b, 'Travel')).toHaveCount(0);
        await linkCopies(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await checkbox(a, 'Travel').click();
        await expect(checkbox(a, 'Travel')).toBeChecked();
        const confirmed = (p: Page) => p.getByText('1 selected · 1 synced before · 1 confirmed this version');
        await Promise.all([a, b].map(p => expect(confirmed(p)).toBeVisible({ timeout: 30000 })));
        await Promise.all([a, b].map(async p => {
            await linkCopies(p, 'Work');
            await checkbox(p, 'Work').click();
            await expect(confirmed(p)).toHaveCount(2, { timeout: 30000 });
            await backFromSyncPanel(p);
        }));
        const status = (name: string) => a.locator('.open-vaults__item').filter({ hasText: name }).locator('.vault-sync-indicator');
        await activateVaultUtility(b, 'Lock');
        await expect(status('Travel')).toHaveAttribute('title', 'Mesh · 0 of 1 confirmed', { timeout: 30000 });
        await contexts[1].setOffline(true);
        const remove = b.getByRole('button', { name: 'Remove Travel.kdbx from this browser' });
        await b.locator('.vault-row-wrap').filter({ has: remove }).hover();
        b.once('dialog', d => d.dismiss());
        await remove.click();
        expect(await pending()).toBe(0);
        b.once('dialog', d => d.accept());
        await remove.click();
        await expect(remove).toHaveCount(0);
        expect(await pending()).toBe(1);
        await expect(status('Travel')).toHaveAttribute('title', 'Mesh · Waiting for device', { timeout: 30000 });
        await contexts[1].setOffline(false);
        await expect(status('Travel')).toHaveCount(0, { timeout: 35000 });
        await expect.poll(pending, { timeout: 10000 }).toBe(0);
        await b.locator('.vault-row[data-vault="Work"]').click();
        await b.locator('#password').fill(password);
        await b.locator('#unlock').click();
        await expect(status('Work')).toHaveAttribute('title', 'Mesh · 1 of 1 confirmed', { timeout: 30000 });
        await edit(b, 'Work Maps', 'Work still syncs');
        await expect(row(a, 'Work still syncs')).toBeVisible({ timeout: 25000 });
        await a.locator('.open-vaults__item').filter({ hasText: 'Travel' }).locator('.open-vaults__select').click();
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await openMeshFromExtensions(a);
        await expectStopped(a);
        await expect(checkbox(a, 'Travel')).not.toBeChecked();
        await linkCopies(a, 'Work');
        await expect(checkbox(a, 'Work')).toBeChecked();
        await activateVaultUtility(b, 'Open another vault');
        await open(b, travel);
        await openMeshFromExtensions(b);
        await linkCopies(b);
        await expect(checkbox(b, 'Travel')).not.toBeChecked();
        await linkCopies(b, 'Work');
        await expect(checkbox(b, 'Work')).toBeChecked();
        await expect(share).not.toBeChecked();
        await expandDeviceOptions(b, 'Laptop');
        await expect(button(b, 'Remove device')).toHaveCount(1);
        // A cancelled unpair cannot revoke either side. A committed unpair
        // survives a reload while the recipient is unavailable.
        b.once('dialog', d => d.dismiss());
        await button(b, 'Remove device').click();
        await selectMeshTab(b, 'Vaults');
        await expect(checkbox(b, 'Work')).toBeChecked();
        await contexts[0].setOffline(true);
        await selectMeshTab(b, 'Devices');
        b.once('dialog', d => d.accept());
        await button(b, 'Remove device').click();
        await expect(button(b, 'Remove device')).toHaveCount(0);
        expect(await pending()).toBe(1);
        await expectMembers(a, ['Phone']);
        await b.reload();
        await expect(b.locator('.vault-row')).toHaveCount(2);
        await contexts[0].setOffline(false);
        await expect(button(a, 'Finish leaving')).toBeVisible({ timeout: 35000 });
        await expect.poll(pending, { timeout: 10000 }).toBe(0);
        await expect(a.locator('.device-sync__leave-vault')).toHaveCount(0);
        await button(a, 'Finish leaving').click();
        await expect(a.getByText('No other devices in this browser profile.')).toBeVisible();
        await expandVaultDetails(a, 'Work');
        await expect(checkbox(a, 'Work')).toHaveCount(0);
        await expect(a.locator('.open-vaults__item')).toHaveCount(2);
        await backFromSyncPanel(a);
        await expect(row(a, 'Travel Maps')).toBeVisible();
        await expect(a.locator('.vault-p2p, .vault-sync-indicator')).toHaveCount(0);
        await a.locator('.open-vaults__item').filter({ hasText: 'Work' }).locator('.open-vaults__select').click();
        await expect(row(a, 'Work still syncs')).toBeVisible();
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

for (const legacy of [false, true]) {
    test(legacy ? 'a missing grant from an earlier version is reconciled without a notice' :
        'removing the last vault online stops sync while the devices stay paired', async ({ browser, baseURL }) => {
        test.setTimeout(100000);
        const server = relay();
        const travel = await vault('Travel');
        const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
        try {
            const [a, b] = await Promise.all(contexts.map(async (context, i) => {
                await server.install(context);
                const p = await context.newPage();
                await p.goto('/next.html');
                await open(p, travel);
                await configure(p, i ? 'Device abc123' : 'Laptop');
                return p;
            }));
            await pair(a, b);
            await Promise.all([a, b].map(p => linkCopies(p)));
            await Promise.all([a, b].map(p => checkbox(p, 'Travel').click()));
            const confirmed = a.locator('.device-sync').getByText('Confirmed', { exact: true });
            await expect(confirmed).toBeVisible({ timeout: 25000 });
            await backFromSyncPanel(b);
            if (legacy) await contexts[1].setOffline(true);
            await activateVaultUtility(b, 'Lock');
            await expect(confirmed).toHaveCount(0, { timeout: 15000 });
            const waiting = legacy ? 'Waiting for the other device' : 'Waiting for vault confirmation';
            await expect(a.locator('.device-sync').getByText(waiting)).toBeVisible({ timeout: 30000 });
            await expect(checkbox(a, 'Travel')).toBeChecked();
            const remove = b.getByRole('button', { name: 'Remove Travel.kdbx from this browser' });
            await b.locator('.vault-row-wrap').filter({ has: remove }).hover();
            b.once('dialog', d => d.accept());
            await remove.click();
            await expect(remove).toHaveCount(0);
            if (legacy) {
                // The old build deleted the grant without leaving an outgoing notice.
                await b.evaluate(() => new Promise<void>((resolve, reject) => {
                    const request = indexedDB.open('FilesCache');
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        const db = request.result;
                        const tx = db.transaction('files', 'readwrite');
                        const prefix = ['device-sync-removal'];
                        tx.objectStore('files').delete(IDBKeyRange.bound(prefix, [...prefix, []], false, true));
                        tx.onabort = () => reject(tx.error);
                        tx.oncomplete = () => { db.close(); resolve(); };
                    };
                }));
                await contexts[1].setOffline(false);
            }
            await expectStopped(a, 40000);
            await expect(a.locator('.device-sync-notice')).toContainText('Device abc123 stopped syncing Travel.');
            await expect(checkbox(a, 'Travel')).not.toBeChecked();
            await expandDeviceOptions(a, 'Device abc123');
            await expect(button(a, 'Remove device')).toHaveCount(1);
            await expect(confirmed).toHaveCount(0);
            await backFromSyncPanel(a);
            await expect(row(a, 'Travel Maps')).toBeVisible();
            await expect(a.locator('.vault-p2p')).toHaveCount(0);
        } finally { await Promise.all(contexts.map(context => context.close())); }
    });
}

test('switching Join QR direction releases the previous camera or invitation', async ({ page }) => {
    test.setTimeout(100000);
    const discovery = relay();
    await discovery.install(page.context());
    await page.goto('/next.html');
    await configure(page, '', true);
    await selectMeshTab(page, 'Devices');
    const tracks = await page.evaluateHandle(() => {
        const tracks: MediaStreamTrack[] = [];
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
            async value() {
                const stream = document.createElement('canvas').captureStream(1);
                tracks.push(...stream.getVideoTracks());
                return stream;
            }
        });
        return tracks;
    });
    const states = () => tracks.evaluate(list => list.map(track => track.readyState));
    await meshSetup(page).join.click();
    await button(page, 'Scan QR code').click();
    await expect.poll(states).toEqual(['live']);
    await button(page, 'Show QR code instead').click();
    await expect.poll(states).toEqual(['ended']);
    const image = page.getByRole('img', { name: 'Private invitation code' });
    await expect(image).toBeVisible();
    await expect.poll(() => discovery.clients.size).toBeGreaterThan(0);
    await button(page, 'Scan QR code instead').click();
    await expect(image).toHaveCount(0);
    await expect.poll(() => discovery.clients.size).toBe(0);
    await expect.poll(states).toEqual(['ended', 'live']);
    await button(page, 'Cancel').click();
    await expect.poll(states).toEqual(['ended', 'ended']);
    await page.getByText('Enter code manually', { exact: true }).click();
    const input = page.getByLabel('Private invitation code', { exact: true });
    await input.fill('invalid');
    await button(page, 'Use invitation').click();
    await expect(page.getByRole('alert')).toContainText('Use the QR code');
    await expect(input).toHaveValue('');
    await button(page, 'Cancel').click();
    await expect(button(page, 'Create network')).toBeVisible();
    await expect(meshSetup(page).join).toBeVisible();
    await expect(page.getByLabel('Enable device sync')).toBeChecked();
});

test('a mobile owner scans a desktop Join QR and both devices must confirm', async ({ browser, baseURL }) => {
    test.setTimeout(100000);
    const server = relay();
    const owner = await browser.newContext({ baseURL, serviceWorkers: 'block', hasTouch: true,
        viewport: { width: 390, height: 844 } });
    const guest = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    try {
        const [phone, laptop] = await Promise.all([owner, guest].map(async (ctx, index) => {
            await server.install(ctx);
            const page = await ctx.newPage();
            await page.goto('/next.html');
            await configure(page, index ? 'Laptop' : 'Phone', true);
            await selectMeshTab(page, 'Devices');
            return page;
        }));
        await createNetwork(phone);
        await meshSetup(phone).add.tap();
        await expect(phone.locator('.device-sync__choices button').first()).toContainText('Scan QR code');
        await meshSetup(laptop).join.click();
        await expect(laptop.locator('.device-sync__choices button').first()).toContainText('Show QR code');
        await button(laptop, 'Show QR code').click();
        const image = await laptop.getByRole('img', { name: 'Private invitation code' }).screenshot();
        await meshSetup(phone).picker.setInputFiles({ name: 'join.png', mimeType: 'image/png', buffer: image });
        const codes = await Promise.all([phone, laptop].map(async page => {
            const code = page.locator('.device-sync__code');
            await expect(code).toBeVisible({ timeout: comparisonMs });
            return code.innerText();
        }));
        expect(codes[0] === codes[1] && /^[A-F0-9]{5} [A-F0-9]{5}$/.test(codes[0])).toBe(true);
        await confirmMeshPair(laptop, phone);
        await expectMembers(laptop, ['Phone']);
        await expectMembers(phone, ['Laptop']);
        await expect(phone.locator('.device-sync__role strong')).toHaveText('This device');
        await expectMemberInvite(laptop);
    } finally { await Promise.all([owner.close(), guest.close()]); }
});

test('a member scans an applicant QR but only the owner can approve admission', async ({ browser, baseURL }) => {
    test.setTimeout(150000);
    const server = relay();
    const names = ['Laptop', 'Phone', 'Tablet'];
    const contexts = await Promise.all(names.map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    try {
        const pages = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await page.goto('/next.html');
            await configure(page, names[index], true);
            return page;
        }));
        const [owner, member, applicant] = pages;
        await pair(owner, member);
        await selectMeshTab(applicant, 'Devices');
        await meshSetup(applicant).join.click();
        await button(applicant, 'Show QR code').click();
        const qr = applicant.getByRole('img', { name: 'Private invitation code' });
        await expect(applicant.getByRole('button', { name: /^Show to (a member|the owner) instead/ })).toHaveCount(0);
        await meshSetup(member).add.click();
        await meshSetup(member).picker.setInputFiles({ name: 'request.png', mimeType: 'image/png', buffer: await qr.screenshot() });
        const codes = await Promise.all([applicant, member].map(async page => {
            const code = page.locator('.device-sync__code');
            await expect(code).toBeVisible({ timeout: comparisonMs });
            await expect(page.getByText('The network owner must approve this request within 24 hours.')).toBeVisible();
            return code.innerText();
        }));
        expect(codes[0] === codes[1] && /^[A-F0-9]{5} [A-F0-9]{5}$/.test(codes[0])).toBe(true);
        await button(applicant, 'Codes match. Request approval').click();
        await expect(applicant.getByText('Waiting for the other device to confirm…')).toBeVisible();
        for (const page of pages) await expect(page.locator('.mesh-join-request')).toHaveCount(0);
        await expect(applicant.locator('.device-sync__peer')).toHaveCount(0);
        await button(member, 'Codes match. Request approval').click();
        await expect(applicant.getByRole('article', { name: 'Request to join Mesh' })).toBeVisible({ timeout: 15000 });
        const request = owner.locator('.mesh-join-request');
        await expect(request.getByText('Invited by Phone')).toBeVisible({ timeout: 30000 });
        await expect(request.getByText('Tablet', { exact: true })).toBeVisible();
        await expect(applicant.locator('.device-sync__peer')).toHaveCount(0);
        await expect(button(member, 'Approve')).toHaveCount(0);
        await expectMembers(member, ['Laptop']);
        await expect(button(applicant, 'View shared vaults')).toHaveCount(0);
        await request.getByRole('button', { name: 'Approve', exact: true }).click();
        await expectThreeConnected(pages, names);
        await button(applicant, 'View shared vaults').click({ timeout: 10000 });
        await expect(applicant.locator('details.vault-offers summary')).toContainText('Ask the vault owner', { timeout: 30000 });
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('mobile photo returns before visibility and a small QR survives camera downscaling', async ({ browser, baseURL }) => {
    test.setTimeout(105000);
    const server = relay();
    const desktop = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    const mobile = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true });
    try {
        const [a, b] = await Promise.all([desktop, mobile].map(async (ctx, i) => {
            await server.install(ctx);
            const p = await ctx.newPage();
            await p.goto('/next.html');
            await configure(p, i ? 'Phone' : 'Laptop', true);
            return p;
        }));
        await selectMeshTab(b, 'Devices');
        await meshSetup(b).join.click();
        const camera = b.locator('.device-sync input[capture]');
        const error = b.locator('.device-sync__setup [role=alert]');
        await camera.setInputFiles({ name: 'broken.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(128) });
        await expect(error).toContainText('Could not open the photo');
        const blank = await b.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1]);
        await camera.setInputFiles({ name: 'blank.png', mimeType: 'image/png', buffer: Buffer.from(blank, 'base64') });
        await expect(error).toContainText('No QR code found');
        expect(server.addresses.size).toBe(0);
        await createNetwork(a);
        await meshSetup(a).invite();
        // Simulate a small, off-center, tilted invitation code in a 12 MP portrait photo.
        const photo = await a.locator('.device-sync img').evaluate(async (image: HTMLImageElement) => {
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = 3024;
            canvas.height = 4032;
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = '#eee';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.translate(1512, 1136);
            ctx.rotate(0.06);
            ctx.drawImage(image, -125, -125, 250, 250);
            const jpeg = canvas.toDataURL('image/jpeg', 0.86).split(',')[1];
            // Release the 12 MP source before the other browser decodes the photo.
            canvas.width = canvas.height = 0;
            return jpeg;
        });
        await b.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }));
        await camera.setInputFiles({ name: 'camera.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(photo, 'base64') });
        await expect(button(b, 'Choose QR photo or file')).toBeVisible();
        await b.evaluate(() => {
            Reflect.deleteProperty(document, 'hidden');
            document.dispatchEvent(new Event('visibilitychange'));
        });
        const code = (p: Page) => p.locator('.device-sync__code');
        await expect(code(b)).toBeVisible({ timeout: 30000 });
        expect(await code(a).textContent()).toBe(await code(b).textContent());
        await confirmMeshPair(a, b);
        await expectMemberControls(b);
        await expectMembers(b, ['Laptop']);
    } finally { await Promise.all([desktop.close(), mobile.close()]); }
});

for (const mode of ['live camera', 'iOS Files']) {
    test(`mobile pairing through ${mode} stops capture and validates the invitation`, async ({ browser, baseURL }) => {
        test.setTimeout(100000);
        const server = relay();
        const desktop = await browser.newContext({ baseURL, serviceWorkers: 'block' });
        const mobile = await browser.newContext({
            baseURL, serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true,
            userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'
        });
        try {
            const [a, b] = await Promise.all([desktop, mobile].map(async ctx => {
                await server.install(ctx);
                const p = await ctx.newPage();
                await p.goto('/next.html');
                await configure(p, '', true);
                await expect(p.getByText('Enable device sync', { exact: true })).toBeVisible();
                await expect(p.locator('.device-sync__self strong')).toHaveText(
                    ctx === mobile ? 'Mobile browser' : 'Desktop browser');
                await expect(button(p, 'Rename this device')).toBeVisible();
                await selectMeshTab(p, 'Devices');
                await expect(p.locator('.device-sync__setup input[type=text]')).toHaveCount(0);
                return p;
            }));
            await createNetwork(a);
            const capture = await b.evaluateHandle((deny) => {
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 640;
                const ctx = canvas.getContext('2d')!;
                const tracks: MediaStreamTrack[] = [];
                Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
                    async value(options: MediaStreamConstraints) {
                        if (!options.video || options.audio !== false) throw Error('video only');
                        if (deny) throw new DOMException('Denied', 'NotAllowedError');
                        const stream = canvas.captureStream(10);
                        tracks.push(...stream.getVideoTracks());
                        ctx.fillStyle = 'white';
                        ctx.fillRect(0, 0, 640, 640);
                        return stream;
                    }
                });
                return { ctx, tracks };
            }, mode === 'iOS Files');
            const states = () => capture.evaluate(({ tracks }) => tracks.map(track => track.readyState));
            await meshSetup(b).join.click();
            const scan = button(b, 'Scan QR code');
            let started: number;
            expect(await states()).toEqual([]);
            await scan.click();
            if (mode === 'iOS Files') {
                await expect(b.getByRole('alert')).toContainText('Camera unavailable');
                await expect(button(b, 'Take a QR photo')).toBeVisible();
                const choose = async () => {
                    const dialog = b.waitForEvent('filechooser');
                    await button(b, 'Choose QR photo or file').click();
                    const picker = await dialog;
                    expect(await picker.element().getAttribute('accept')).toBeNull();
                    return picker;
                };
                await (await choose()).setFiles({ name: 'wrong.kwx-pair', mimeType: 'application/octet-stream', buffer: Buffer.from('{}') });
                await expect(b.getByRole('alert')).toContainText('Use the QR code');
                const expired = JSON.stringify(['kwx2', Date.now() - 1, 'a'.repeat(64), 'b'.repeat(64)]);
                await (await choose()).setFiles({ name: 'expired.kwx-pair', mimeType: '', buffer: Buffer.from(expired) });
                await expect(b.getByRole('alert')).toContainText('10-minute window');
                expect(server.addresses.size).toBe(0);
                await meshSetup(a).invite();
                await expect(a.locator('.device-sync__setup')).toContainText('10 minutes');
                const download = a.waitForEvent('download');
                await button(a, 'Download invitation').click();
                const invitation = await download;
                expect(invitation.suggestedFilename()).toBe('invite.kwx-pair');
                started = Date.now();
                await (await choose()).setFiles({ name: invitation.suggestedFilename(), mimeType: 'application/octet-stream',
                    buffer: await readFile(await invitation.path()) });
            } else {
                await expect(b.locator('.device-sync video')).toBeVisible();
                await expect.poll(states).toEqual(['live']);
                await button(b, 'Cancel').click();
                await expect.poll(states).toEqual(['ended']);
                await scan.click();
                await expect.poll(states).toEqual(['ended', 'live']);
                await b.evaluate(() => {
                    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
                    document.dispatchEvent(new Event('visibilitychange'));
                    Reflect.deleteProperty(document, 'hidden');
                    document.dispatchEvent(new Event('visibilitychange'));
                });
                await expect.poll(states).toEqual(['ended', 'ended']);
                // Closing the panel must release capture even without Cancel.
                await scan.click();
                await expect.poll(states).toEqual(['ended', 'ended', 'live']);
                await button(b, 'Back').click();
                await expect.poll(states).toEqual(['ended', 'ended', 'ended']);
                await expect(b.locator('.device-sync video')).toHaveCount(0);
                await button(b, 'Set up Mesh').click();
                await meshSetup(b).join.click();
                expect(server.addresses.size).toBe(0);
                await meshSetup(a).invite();
                const src = await a.locator('.device-sync img').getAttribute('src');
                await scan.click();
                await expect.poll(states).toEqual(['ended', 'ended', 'ended', 'live']);
                started = Date.now();
                await capture.evaluate(async ({ ctx, tracks }, url) => {
                    const img = new Image();
                    img.src = url!;
                    await img.decode();
                    // A camera produces new frames even when the invitation remains stationary.
                    // Drawing just once can leave captureStream stuck on its first blank frame.
                    const track = tracks[tracks.length - 1];
                    const frame = () => {
                        if (track.readyState === 'ended') return;
                        ctx.drawImage(img, 106, 106);
                        window.setTimeout(frame, 100);
                    };
                    frame();
                }, src);
                await expect.poll(states, { timeout: 15000 }).toEqual(['ended', 'ended', 'ended', 'ended']);
                await expect(b.locator('.device-sync video')).toBeHidden();
            }
            const code = (p: Page) => p.locator('.device-sync__code');
            await expect(code(b)).toBeVisible({ timeout: 30000 });
            await expect(code(a)).toBeVisible({ timeout: 30000 });
            const comparisonMs = Date.now() - started;
            expect(await code(a).textContent()).toBe(await code(b).textContent());
            for (const p of [a, b]) await expect(p.locator('.device-sync__peer')).toHaveCount(0);
            const approved = Date.now();
            await confirmMeshPair(a, b);
            await Promise.all([a, b].map(async p => {
                const peer = p === a ? 'Mobile browser' : 'Desktop browser';
                await expect(p.getByText('Added ' + peer, { exact: true })).toBeVisible({ timeout: 15000 });
                await expect(p.locator('.device-sync video')).toHaveCount(0);
                await expandMembers(p);
                await expect(p.locator('.device-sync__peer .device-sync__member-name strong')).toHaveText(peer);
                if (p === a) {
                    await expandDeviceOptions(p, peer);
                    await expect(button(p, 'Remove device')).toBeVisible();
                } else await expectMemberControls(p);
                await selectMeshTab(p, 'Vaults');
                await expect(p.getByRole('checkbox', { name: /^(Share|Sync) / })).toHaveCount(0);
            }));
            test.info().annotations.push({ type: 'loopback', description:
                `Invitation to codes ${comparisonMs} ms, approval to both paired ${Date.now() - approved} ms` });
            await expect(b.locator('.device-sync video')).toHaveCount(0);
        } finally { await Promise.all([desktop.close(), mobile.close()]); }
    });
}

test('four browsers keep an offline member removed when a stale peer returns without the owner', async ({ browser, baseURL }) => {
    test.setTimeout(210000);
    const server = relay();
    const names = ['Laptop', 'Phone', 'Tablet', 'Office'];
    const contexts = await Promise.all(names.map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    const [laptop, phone, tablet, office] = contexts;
    async function reopen(context: BrowserContext) {
        const page = await context.newPage();
        await visitApp(page);
        await button(page, 'Set up Mesh').click();
        return page;
    }
    async function expectRoster(page: Page, peers: string[], online: number) {
        await expectMembers(page, peers);
        await expect(page.getByText(`${online} of ${peers.length} online`, { exact: true })).toBeVisible({ timeout: 35000 });
    }
    try {
        const pages = await Promise.all(contexts.map(async (context, index) => {
            await server.install(context);
            const page = await context.newPage();
            await visitApp(page);
            await configure(page, names[index], true);
            return page;
        }));
        const [owner, witness, removed, stale] = pages;
        await pair(owner, witness);
        for (const member of [removed, stale]) {
            await inviteMember(owner, member, { viaFile: true });
        }
        await Promise.all(pages.map((page, i) => expectRoster(page, names.filter((_, j) => i !== j), 3)));

        // Both Tablet and Office miss the removal. Only Phone can relay it after Laptop closes.
        await Promise.all([removed.close(), stale.close()]);
        await expectRoster(owner, ['Phone', 'Tablet', 'Office'], 1);
        await expandDeviceOptions(owner, 'Tablet');
        const target = owner.locator('.device-sync__peer').filter({ has: owner.getByText('Tablet', { exact: true }) });
        owner.once('dialog', dialog => dialog.accept());
        await target.getByRole('button', { name: 'Remove device', exact: true }).click();
        await Promise.all([
            expectRoster(owner, ['Phone', 'Office'], 1),
            expectRoster(witness, ['Laptop', 'Office'], 1)
        ]);
        await owner.close();
        await witness.reload();
        await button(witness, 'Set up Mesh').click();
        await expectRoster(witness, ['Laptop', 'Office'], 0);

        const returning = await reopen(office);
        await expectRoster(returning, ['Laptop', 'Phone'], 1);
        // Recheck Phone after the exchange so its original list cannot satisfy the assertion early.
        await expectRoster(witness, ['Laptop', 'Office'], 1);
        await expectMemberControls(returning);

        // A lone reload proves Office persisted the update instead of fetching it again.
        await witness.close();
        await returning.reload();
        await button(returning, 'Set up Mesh').click();
        await expectRoster(returning, ['Laptop', 'Phone'], 0);
        const restored = await reopen(phone);
        await expectRoster(restored, ['Laptop', 'Office'], 1);

        const [original, evicted] = await Promise.all([reopen(laptop), reopen(tablet)]);
        await expect(button(evicted, 'Finish leaving')).toBeVisible({ timeout: 35000 });
        await expect(evicted.locator('.device-sync__peer')).toHaveCount(0);
        await Promise.all([
            expectRoster(original, ['Phone', 'Office'], 2),
            expectRoster(restored, ['Laptop', 'Office'], 2),
            expectRoster(returning, ['Laptop', 'Phone'], 2)
        ]);
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});

cleanupTest('an offline member learns the new owner from the restarted successor and accepts its next roster',
    { tag: '@mesh-offline-ownership' }, async ({ browser, baseURL, localStun }) => {
    test.setTimeout(210000);
    const server = relay();
    const names = ['Laptop', 'Phone', 'Tablet'];
    const contexts = await Promise.all(names.map(() => browser.newContext({ baseURL, serviceWorkers: 'block' })));
    const owner = (page: Page) => page.locator('.device-sync__role strong');
    const notice = (page: Page) => page.getByRole('region', { name: 'Network ownership', exact: true });
    async function reopen(context: BrowserContext) {
        const page = await context.newPage();
        await visitApp(page);
        await button(page, 'Set up Mesh').click();
        return page;
    }
    async function expectRoster(page: Page, peers: string[], online: number) {
        await expectMembers(page, peers);
        await expect(page.getByText(`${online} of ${peers.length} online`, { exact: true })).toBeVisible({ timeout: 35000 });
    }
    try {
        const pages = await Promise.all(contexts.map(async (context, i) => {
            await server.install(context);
            const page = await context.newPage();
            await visitApp(page);
            await configure(page, names[i], true, localStun);
            return page;
        }));
        const [laptop, phone, tablet] = pages;
        await pair(laptop, phone);
        await inviteMember(laptop, tablet, { viaFile: true });
        await Promise.all(pages.map((page, i) => expectRoster(page, names.filter((_, j) => j !== i), 2)));
        await expect(owner(tablet)).toHaveText('Laptop');

        await tablet.close();
        await Promise.all([
            expectRoster(laptop, ['Phone', 'Tablet'], 1),
            expectRoster(phone, ['Laptop', 'Tablet'], 1)
        ]);
        await selectMeshTab(laptop, 'Settings');
        const transfer = button(laptop, 'Transfer ownership to Phone');
        await expect(transfer).toBeVisible({ timeout: 30000 });
        await transfer.click();
        await button(laptop, 'Send offer').click();
        await expect(notice(phone).getByRole('alert')).toContainText('Laptop wants this device to become the network owner.');
        await notice(phone).getByRole('button', { name: 'Accept ownership', exact: true }).click();
        await Promise.all([laptop, phone].map(page => expect(notice(page).getByRole('status'))
            .toHaveText('Network ownership transferred.', { timeout: 30000 })));
        await expect(owner(laptop)).toHaveText('Phone');
        await expect(owner(phone)).toHaveText('This device');
        await Promise.all([laptop.close(), phone.close()]);

        // With both participants gone the returning member still has the old owner.
        const returning = await reopen(contexts[2]);
        await expectRoster(returning, ['Laptop', 'Phone'], 0);
        await expect(owner(returning)).toHaveText('Laptop');

        // Only Phone's persisted handoff can bring Tablet up to date.
        const successor = await reopen(contexts[1]);
        await expect(owner(successor)).toHaveText('This device');
        await expect(owner(returning)).toHaveText('Phone', { timeout: 35000 });
        await Promise.all([
            expectRoster(successor, ['Laptop', 'Tablet'], 1),
            expectRoster(returning, ['Laptop', 'Phone'], 1)
        ]);
        await expectMemberControls(returning);
        await expandDeviceOptions(successor, 'Laptop');
        const former = successor.locator('.device-sync__peer').filter({ has: successor.getByText('Laptop', { exact: true }) });
        successor.once('dialog', dialog => dialog.accept());
        await former.getByRole('button', { name: 'Remove device', exact: true }).click();
        await Promise.all([expectRoster(successor, ['Tablet'], 1), expectRoster(returning, ['Phone'], 1)]);

        // Reload without any peer to prove both changes survived locally.
        await successor.close();
        await returning.reload();
        await button(returning, 'Set up Mesh').click();
        await expectRoster(returning, ['Phone'], 0);
        await expect(owner(returning)).toHaveText('Phone');
        await expectMemberControls(returning);
        expect([...server.addresses]).toEqual(['wss://relay.example.test/']);
    } finally { await Promise.all(contexts.map(context => context.close())); }
});
