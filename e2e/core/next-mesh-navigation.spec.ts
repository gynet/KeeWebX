import { expect, test, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DeviceNetwork } from '../../shared/mesh/src';
import { isTemporaryInvitation } from '../../shared/p2p/src/pairing';
import { decodeInvitation } from '../../shared/p2p/src/qr';
import { relay } from './loopback-relay';
import { tapVisibleCenter } from './touch-target';
import { goOnline, openSettings, openSyncPanel, simulateOffline } from './queue-editor';
import { configuredDevices } from './queue-target';
import { revisionFixture } from './revision-fixture';
import { activateVaultUtility, backFromSyncPanel, expectMemberInvite, meshSetup, openMeshFromExtensions } from './vault-utilities';

test.use({ serviceWorkers: 'block' });

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const tabs = ['Devices', 'Vaults', 'Settings'] as const;
const tab = (page: Page, name: typeof tabs[number]) => page.getByRole('tab', { name, exact: true });

async function seedLastSeen(other: Page) {
    const at = Date.UTC(2024, 0, 2, 3, 4);
    await other.evaluate(async timestamp => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            const key = ['device-sync-devices', 1];
            await cache.edit(store => {
                const read = store.get(key);
                read.onsuccess = () => {
                    const devices = read.result as { name: string; lastSeen?: number }[];
                    const studio = devices.find(device => device.name === 'Studio');
                    if (!studio) throw Error('Missing synthetic Studio device');
                    studio.lastSeen = timestamp;
                    store.put(devices, key);
                };
            });
        } finally { cache.db.close(); }
    }, at);
    return new Date(at).toISOString();
}

async function expectMeshHome(page: Page) {
    const overview = page.getByRole('main', { name: 'Mesh', exact: true });
    await expect(overview.getByRole('heading', { level: 1, name: 'Mesh' })).toBeFocused();
    await expect(page.locator('.device-sync')).toHaveCount(1);
    await expect(overview.locator('.device-sync')).toBeVisible();
    await expect(overview.getByRole('tablist').getByRole('tab')).toHaveText([...tabs]);
    await expect(overview.getByRole('tab', { selected: true })).toHaveAccessibleName('Devices');
    await expect(overview.getByRole('tabpanel')).toHaveAccessibleName('Devices');
    await expect(page.getByRole('navigation', { name: 'Extension views' })).toHaveCount(0);
    expect(await overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    return overview;
}

async function openMesh(page: Page, entry = 'Mesh') {
    const launch = button(page, entry);
    await expect(launch).toHaveCount(1);
    await launch.click();
    return expectMeshHome(page);
}

async function checkSyncToggle(page: Page, checked: boolean) {
    // Count hidden copies too. Each tab must share one control above the tab bar.
    const label = page.locator('.device-sync__toggle');
    await expect(label).toHaveCount(1);
    const toggle = label.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeChecked({ checked });
    const [control, bar] = await Promise.all([label.boundingBox(), page.getByRole('tablist').boundingBox()]);
    expect(control!.y + control!.height).toBeLessThanOrEqual(bar!.y);
}

async function checkEmptyVaults(page: Page) {
    await tab(page, 'Vaults').click();
    await expect(page.getByText('Open a vault to manage sharing.', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Vaults', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Add device|Show QR code|Scan QR code|Vault settings)/ })).toHaveCount(0);
    await expect(page.getByRole('region', { name: groupNames })).toHaveCount(0);
}

test('the start screen opens all Mesh tabs even before sync or a vault is configured', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await simulateOffline(page);
    await page.goto('/next.html');
    const shortcut = page.locator('.start__utilities').getByRole('button', { name: 'Mesh', exact: true });
    await expect(button(page, 'Set up Mesh')).toBeVisible();
    await expect(shortcut).toBeVisible();
    await openMesh(page);
    await checkSyncToggle(page, false);
    await expect(page.getByRole('tabpanel').getByText('Mesh (Beta)', { exact: true })).toBeVisible();
    await expect(page.getByRole('tabpanel').getByText('Device Sync · Deprecated', { exact: true })).toHaveCount(0);
    await tab(page, 'Devices').focus();
    for (const [key, target] of [
        ['ArrowRight', 'Vaults'], ['ArrowLeft', 'Devices'], ['End', 'Settings'], ['Home', 'Devices']
    ] as const) {
        await page.keyboard.press(key);
        await expect(tab(page, target)).toBeFocused();
        await expect(page.getByRole('tab', { selected: true })).toHaveAccessibleName(target);
        await expect(page.getByRole('tabpanel')).toHaveAccessibleName(target);
        await checkSyncToggle(page, false);
    }
    await checkEmptyVaults(page);
    const toggle = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await toggle.check();
    await expect(tab(page, 'Vaults')).toHaveAttribute('aria-selected', 'true');
    await checkSyncToggle(page, true);
    await tab(page, 'Settings').click();
    await checkSyncToggle(page, true);
    await tab(page, 'Devices').click();
    await checkSyncToggle(page, true);
    await button(page, 'Back').click();
    await expect(shortcut).toBeFocused();
    await page.reload();
    await openMesh(page, 'Set up Mesh');
    await checkSyncToggle(page, true);
    await toggle.uncheck();
    await button(page, 'Back').click();
    await expect(shortcut).toBeVisible();
    await expect(button(page, 'Set up Mesh')).toBeFocused();
    await page.reload();
    await openMesh(page);
    await checkSyncToggle(page, false);
});

test.describe('installed Mesh navigation', () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test.beforeEach(async ({ page }) => {
        await relay().install(page.context());
        await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
        await page.goto('/next.html');
        await openMesh(page, 'Set up Mesh');
        await page.getByRole('checkbox', { name: 'Enable device sync', exact: true }).check();
        await expect(button(page, 'Create network')).toHaveAccessibleDescription('Start a new Mesh. This device approves new members.');
        await expect(meshSetup(page).join).toHaveAccessibleDescription('Connect to a Mesh you already use.');
        await expect(meshSetup(page).picker).toHaveCount(0);
        await button(page, 'Create network').tap();
    });

    test('owner guidance expands in place without changing sync or starting an invitation', async ({ page }) => {
        const role = page.locator('.device-sync__role');
        const summary = role.locator('summary');
        const tip = role.getByText(/Before replacing this device/);
        await expect(page.locator('.mesh-owner-choice')).toHaveCount(0);
        await expect(tip).toBeHidden();
        await tapVisibleCenter(summary);
        await expect(tip).toBeVisible();
        await expect(tip).toContainText('Headless devices can’t own a Mesh.');
        await expect(role).toContainText('Members can sync while the network owner is offline.');
        await expect(role).toContainText('Each vault keeps its own owner and sharing settings.');
        await tapVisibleCenter(summary);
        await expect(tip).toBeHidden();
        await expect(meshSetup(page).add).toBeEnabled();
        await checkSyncToggle(page, true);
    });

    test('connection settings opens before or during an invitation without pausing sync', async ({ page }) => {
        const { setup, add, show } = meshSetup(page);
        const mode = setup.getByText('Direct only · TURN off', { exact: true });
        const heading = page.getByRole('heading', { name: 'Connection settings', exact: true });
        async function checkSettings() {
            await expect(tab(page, 'Settings')).toHaveAttribute('aria-selected', 'true');
            await expect(heading).toBeFocused();
            await expect(heading).toBeInViewport();
            await checkSyncToggle(page, true);
        }

        await expect(mode).toHaveCount(0);
        await add.tap();
        await expect(mode).toBeVisible();
        await button(page, 'Connection settings').tap();
        await checkSettings();
        await tab(page, 'Devices').tap();
        await show.tap();
        await expect(setup.getByRole('img', { name: 'Private invitation code' })).toBeVisible();
        await expect(mode).toBeVisible();
        await button(page, 'Cancel and check settings').tap();
        await checkSettings();
        // The Devices tab stays mounted, so check that cancellation removed the QR.
        await expect(setup.locator('img')).toHaveCount(0);
        await tab(page, 'Devices').tap();
        await expect(mode).toBeVisible();
        await show.tap();
        await checkInvitation(page);
        await button(page, 'Cancel').tap();
        await checkSyncToggle(page, true);
    });

    test('a slow QR encoder never blocks Cancel, a fresh invite or navigation', async ({ page, context }) => {
        await page.setViewportSize({ width: 320, height: 568 });
        const { add, show } = meshSetup(page);
        await add.tap();
        const cancel = button(page, 'Cancel');
        // Hold only the first worker script. The second attempt must use the real build.
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let requested = false;
        await context.route('**/js/mesh-qr.js', async route => {
            requested = true;
            await held;
            await route.abort();
        }, { times: 1 });
        try {
            await show.tap();
            await expect.poll(() => requested).toBe(true);
            await expect(page.locator('.mesh-qr-pending')).toBeVisible();
            await expect(cancel).toBeInViewport({ ratio: 1 });
            await tapVisibleCenter(cancel);
            await expect(show).toBeEnabled();
            await expect(page.getByLabel('Enable device sync')).toBeEnabled();
            await expect(tab(page, 'Settings')).toBeEnabled();
        } finally { release(); }
        await show.tap();
        await checkInvitation(page);
        await expect(cancel).toBeInViewport({ ratio: 1 });
        await tapVisibleCenter(cancel);
        await tab(page, 'Settings').tap();
        await checkSyncToggle(page, true);
    });

    test('tapping near or on Back during an invitation never pauses device sync', async ({ page }) => {
        const mesh = page.getByRole('main', { name: 'Mesh', exact: true });
        const toggle = mesh.getByRole('checkbox', { name: 'Enable device sync', exact: true });
        const { invite, add } = meshSetup(page);
        const back = button(page, 'Back');
        const startInvite = async () => {
            await invite(true);
            await expect(mesh.getByRole('img', { name: 'Private invitation code' })).toBeVisible();
            await expect(toggle).toBeDisabled();
            const pane = mesh.locator('.settings__scroll');
            await pane.evaluate(el => { el.scrollTop = 36; });
            await expect(pane).toHaveJSProperty('scrollTop', 36);
            const header = (await mesh.locator('header').first().boundingBox())!;
            expect((await pane.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
        };

        await startInvite();
        // Header padding must never reach a control in the scrolling pane.
        const box = (await back.boundingBox())!;
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height + 5);
        // Either staying in Mesh or snapping to Back is fine. Check the saved
        // preference in a fresh view before exercising the exact button.
        await page.reload();
        await openMesh(page, 'Set up Mesh');
        await expect(toggle).toBeChecked();
        await startInvite();
        await tapVisibleCenter(back);
        await expect(button(page, 'Set up Mesh')).toBeVisible();
        await openMesh(page, 'Set up Mesh');
        await expect(toggle).toBeEnabled();
        await expect(toggle).toBeChecked();
        // Also cover engines that never snap a tap outside the button.
        // Only the switch itself may pause sync on this device.
        await mesh.getByText('Enable device sync', { exact: true }).tap();
        await expect(toggle).toBeChecked();
        await expect(add).toBeEnabled();
    });
});

const groups = ['Mesh members', 'Local backups', 'Linked devices'] as const;
type DeviceGroup = typeof groups[number];
const groupNames = new RegExp('^(' + groups.join('|') + ')$');
const group = (page: Page, name: DeviceGroup) => page.getByRole('region', { name, exact: true });

// A device name can match the adjacent client or role badge, e.g. Headless.
const deviceName = (section: Locator, name: string) =>
    section.locator('.device-sync__member-name strong').getByText(name, { exact: true });

type GroupContents = Partial<Record<DeviceGroup, string[]>>;
const expectedGroups = {
    owner: { 'Mesh members': ['Headless'] },
    'owner-with-backup': { 'Mesh members': ['Laptop'], 'Local backups': ['Headless'] },
    member: { 'Mesh members': ['Headless', 'Laptop'] },
    'legacy-headless': { 'Local backups': ['Headless'] },
    'legacy-browser': { 'Linked devices': ['Laptop'] },
    'legacy-mixed': { 'Local backups': ['Headless'], 'Linked devices': ['Laptop'] }
} satisfies Record<string, GroupContents>;
type Directory = keyof typeof expectedGroups;

async function checkGroups(page: Page, expected: GroupContents) {
    await expect(page.getByRole('region', { name: groupNames })).toHaveCount(Object.keys(expected).length);
    for (const name of groups) {
        const section = group(page, name);
        const names = expected[name];
        if (!names) {
            await expect(section).toHaveCount(0);
            continue;
        }
        const heading = section.getByRole('button', { name, exact: true });
        await expect(heading).toHaveAttribute('aria-expanded', 'true');
        await expect(heading).toHaveAccessibleDescription('0 of ' + names.length + ' online');
        await expect(section.locator('.device-sync__member-name strong')).toHaveText(names);
        for (const label of names) await expect(deviceName(section, label)).toBeVisible();
        await expect(section.getByRole('combobox')).toHaveCount(0);
        await expect(section.getByText('Backs up this device only · Not a Mesh member', { exact: true })).toHaveCount(
            name === 'Local backups' ? names.length : 0);
        if (name !== 'Mesh members') await expect(section.getByText(/^Member list version/)).toHaveCount(0);
        expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
}

async function openWithDirectory(page: Page, role: Directory) {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await openMesh(page, 'Set up Mesh');
    await page.getByRole('checkbox', { name: 'Enable device sync', exact: true }).check();
    const owning = role === 'owner' || role === 'owner-with-backup';
    if (owning) {
        await button(page, 'Create network').click();
        await expect(meshSetup(page).add).toBeVisible();
        await tab(page, 'Settings').click();
        await expect(button(page, 'Dissolve network')).toBeVisible();
    }
    await button(page, 'Back').click();

    // Seed a synthetic directory without creating or unlocking a vault.
    const other = await page.context().newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(other);
    await other.evaluate(async ({ role, owning }) => {
        const { open, nonce, signer } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const key = ['device-sync-membership', 1];
            const [network] = await cache.values(IDBKeyRange.only(key)) as (DeviceNetwork | undefined)[];
            if (owning ? network?.role !== 'owner' || network.phase !== 'joined' : !!network) {
                throw Error('Unexpected network in fixture');
            }
            const { deviceKey, generateIdentity } = window.networkAdmission;
            if (role.startsWith('legacy-') && !(await cache.values(IDBKeyRange.only(deviceKey()))).length) {
                const original = await generateIdentity();
                await cache.edit(store => store.add(original, deviceKey()));
            }
            const peer = { key: (await signer()).publicKey, secret: nonce(), name: 'Headless',
                kind: 'headless' as const, reportedVersion: '0.5.0-beta.10' };
            const laptop = { key: (await signer()).publicKey, secret: nonce(), name: 'Laptop',
                reportedVersion: '0.5.0-beta.11', reportedMeshVersion: '0.2.3' };
            if (network?.phase === 'joined') {
                const { device, publishRoster } = window.networkAdmission;
                const revision = network.revision + 1;
                const admission = { ownerKey: network.ownerKey, networkId: network.networkId, roster: true as const,
                    admission: nonce() };
                // Store the local link first to catch grouping by insertion order or by kind alone.
                const devices = role === 'owner-with-backup' ? [peer, { ...laptop, ...admission }] :
                    [{ ...peer, ...admission }];
                const roster = await publishRoster(await device(cache), network.networkId, revision, devices);
                await cache.edit(store => {
                    store.put({ ...network, revision }, key);
                    store.add(devices, ['device-sync-devices', 1]);
                    store.add(roster, ['device-sync-roster', 1]);
                });
                return;
            }
            await cache.edit(store => {
                if (role === 'member') {
                    const ownerKey = laptop.key;
                    const membership = { phase: 'joined', role: 'member', networkId: nonce(), ownerKey, revision: 1 } as const;
                    const common = { ownerKey, networkId: membership.networkId, roster: true };
                    store.put(membership, key);
                    store.add([
                        { ...peer, ...common, admission: nonce() },
                        { ...laptop, ...common, admission: nonce() }
                    ], ['device-sync-devices', 1]);
                    return;
                }
                const devices = role === 'legacy-mixed' ? [peer, laptop] : role === 'legacy-browser' ? [laptop] : [peer];
                store.add(devices, ['device-sync-devices', 1]);
            });
        } finally { cache.db.close(); }
    }, { role, owning });
    await other.close();
    await page.reload();
    const overview = await openMesh(page);
    await checkGroups(page, expectedGroups[role]);
    const deprecated = overview.getByRole('tabpanel').getByText('Device Sync · Deprecated', { exact: true });
    if (role.startsWith('legacy-')) await expect(deprecated).toBeVisible();
    else await expect(deprecated).toHaveCount(0);
    await expect(overview.getByRole('region', { name: 'Vaults', exact: true })).toHaveCount(0);
}

async function checkMemberSettings(page: Page, exit: 'Dissolve network' | 'Leave network', name = 'Headless') {
    await tab(page, 'Settings').click();
    await expect(page.getByRole('checkbox', { name: 'Enable device sync', exact: true })).toBeChecked();
    await expect(button(page, 'Rename this device')).toBeVisible();
    await expect(button(page, exit)).toBeVisible();
    await expect(page.getByText(name, { exact: true }).filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Add device|Show QR code|Scan QR code|Connect browser)/ })).toHaveCount(0);
    const settings = page.getByRole('tabpanel', { name: 'Settings', exact: true });
    await expect(settings.getByRole('region', { name: groupNames, includeHidden: true })).toHaveCount(0);
    await tab(page, 'Devices').click();
    await expect(tab(page, 'Devices')).toHaveAttribute('aria-selected', 'true');
    await expect(deviceName(page.getByRole('region', { name: groupNames }), name)).toBeVisible();
}

test('an owner can scan or show a QR code directly from Add device', async ({ page }) => {
    await openWithDirectory(page, 'owner');
    const members = group(page, 'Mesh members');
    const { setup, add, show, scan, picker, back } = meshSetup(page);
    await expect(page.getByText('Network owner', { exact: true })).toBeVisible();
    await expect(page.locator('.device-sync__role').getByText('This device', { exact: true })).toBeVisible();
    await expect(button(page, 'Add device')).toHaveCount(1);
    await expect(add.or(members).first()).toHaveAccessibleName('Add device');
    await expect(add).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: /^Invite device|^Add Headless|^Add Connect browser/ })).toHaveCount(0);
    await expect(scan.or(show)).toHaveCount(0);
    await expect(picker).toHaveCount(0);
    await add.click();
    await expect(scan).toBeInViewport({ ratio: 1 });
    await expect(show).toBeInViewport({ ratio: 1 });
    await expect(scan).toBeEnabled();
    await expect(show).toBeEnabled();
    await expect(setup.getByRole('button', { name: /Headless|Scan browser QR|Phone, tablet or computer|Connect browser|Show Connect QR/ })).toHaveCount(0);
    await expect(setup).toContainText('To add a Headless backup device, scan the QR code in its terminal or open its invitation file.');
    await expect(picker).toHaveCount(1);
    await expect(setup.getByRole('button', { name: 'Choose QR photo or file' })).toBeEnabled();
    await expect(setup.locator('img, video:not([hidden])')).toHaveCount(0);
    await back.click();
    await expect(add).toBeVisible();
    await expect(picker).toHaveCount(0);
    await checkSyncToggle(page, true);
    await expect(members.getByText('Headless node', { exact: true })).toBeVisible();
    await expect(members.getByText('v0.5.0-beta.10', { exact: true })).toBeVisible();
    await expect(members.getByText('Member list version · 2', { exact: true })).toBeVisible();
    await button(page, 'Back').click();
    await button(page, 'Extensions').click();
    await openMesh(page);
    await expect(add).toBeInViewport({ ratio: 1 });
    await expect(deviceName(members, 'Headless')).toBeVisible();
    const enabled = page.getByRole('checkbox', { name: 'Enable device sync', exact: true });
    await enabled.uncheck();
    await expect(add.or(show).or(scan)).toHaveCount(0);
    await expect(page.getByText('Enable device sync to invite another device.', { exact: true })).toBeVisible();
    await expect(deviceName(members, 'Headless')).toBeVisible();
    await enabled.check();
    await expect(add).toBeVisible();
    await checkEmptyVaults(page);
    await checkMemberSettings(page, 'Dissolve network');
    await expect(add).toBeVisible();

    // Return after the five-second directory cache expires. This refresh
    // must reread membership even if the browser deferred its expiry timer.
    await page.clock.setFixedTime(await page.evaluate(() => Date.now() + 5001));
    // Restore reads on the manual retry click.
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (Array.isArray(key) && key[0] === 'device-sync-membership') {
                throw new DOMException('Read unavailable', 'UnknownError');
            }
            return get.call(this, key);
        };
        window.addEventListener('click', () => { IDBObjectStore.prototype.get = get; }, { capture: true, once: true });
        window.dispatchEvent(new Event('pageshow'));
    });
    const retry = page.getByRole('alert').getByRole('button', { name: 'Try again', exact: true });
    await expect(retry).toBeVisible();
    await expect(deviceName(members, 'Headless')).toBeVisible();
    await expect(add.or(show).or(scan)).toHaveCount(0);
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(deviceName(members, 'Headless')).toBeVisible();
    await expect(add).toBeVisible();
});

test('a narrow screen keeps Mesh members and local backups distinct after folding and reloading', async ({ page }) => {
    await openWithDirectory(page, 'owner-with-backup');
    const members = group(page, 'Mesh members');
    const backups = group(page, 'Local backups');
    const laptop = deviceName(members, 'Laptop');
    const headless = deviceName(backups, 'Headless');
    const memberHeading = button(page, 'Mesh members');
    const backupHeading = button(page, 'Local backups');
    const memberOptions = button(page, 'Device options for Laptop');
    const backupOptions = button(page, 'Device options for Headless');
    const disconnect = backups.getByRole('button', { name: 'Disconnect backup', exact: true });

    async function checkVersions() {
        await expect(members.getByText('Member list version · 2', { exact: true })).toBeVisible();
        await expect(members.getByText('v0.5.0-beta.11', { exact: true })).toBeVisible();
        await expect(members.getByText('v0.2.3', { exact: true })).toBeVisible();
        await expect(backups.getByText('v0.5.0-beta.10', { exact: true })).toBeVisible();
        await expect(backups.locator('.mesh-extension-version')).toHaveCount(0);
    }

    await checkVersions();
    await memberHeading.click();
    await expect(memberHeading).toHaveAttribute('aria-expanded', 'false');
    await expect(laptop).toBeHidden();
    await expect(headless).toBeVisible();
    await memberHeading.click();
    await backupHeading.click();
    await expect(backupHeading).toHaveAttribute('aria-expanded', 'false');
    await expect(headless).toBeHidden();
    await expect(laptop).toBeVisible();
    await backupHeading.click();

    await memberOptions.click();
    await expect(members.getByRole('button', { name: 'Remove device', exact: true })).toBeVisible();
    await expect(disconnect).toHaveCount(0);
    await backupOptions.click();
    await expect(memberOptions).toHaveAttribute('aria-expanded', 'false');
    await expect(disconnect).toBeVisible();
    await expect(backups.getByRole('button', { name: /^(Remove device|Transfer ownership)/ })).toHaveCount(0);
    await expect(backups.getByRole('combobox')).toHaveCount(0);
    expect(await backups.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const [message] = await Promise.all([
        page.waitForEvent('dialog').then(async dialog => {
            await dialog.dismiss();
            return dialog.message();
        }),
        disconnect.click()
    ]);
    expect(message).toBe('Disconnect Headless from this device only? Existing backups will be kept.');
    await page.reload();
    await openMesh(page);
    await checkGroups(page, expectedGroups['owner-with-backup']);
    await checkVersions();
});

test('a member can invite a browser for owner approval but cannot add Headless', async ({ page }) => {
    await openWithDirectory(page, 'member');
    const members = group(page, 'Mesh members');
    await expect(page.locator('.device-sync__role').getByText('Laptop', { exact: true })).toBeVisible();
    const owner = page.locator('.device-sync__role');
    await owner.locator('summary').click();
    await expect(owner.getByText(/The owner approves new devices/)).toBeVisible();
    await expect(owner.getByText(/Before replacing this device/)).toHaveCount(0);
    await expect(owner.getByText(/To make this device the owner/)).toBeVisible();
    await owner.locator('summary').click();
    await expectMemberInvite(page);
    await expect(deviceName(members, 'Laptop')).toBeVisible();
    await checkMemberSettings(page, 'Leave network');
});

const createMesh = (page: Page) => button(page, 'Create Mesh to invite devices');

for (const role of ['legacy-browser', 'legacy-mixed'] as const) {
    test(`a ${role} directory cannot claim ownership to invite devices`, async ({ page }) => {
        await openWithDirectory(page, role);
        await expect(page.getByText(/Existing devices can still sync outside Mesh/)).toBeVisible();
        await expect(createMesh(page)).toHaveCount(0);
        await expect(page.getByRole('button', { name: /^(Add device|Show QR code|Scan QR code|Connect browser)/ })).toHaveCount(0);
        await checkMemberSettings(page, 'Leave network', role === 'legacy-browser' ? 'Laptop' : 'Headless');
    });
}

// Read the persisted directory from the isolated fixture, independently of the panel's cached state.
async function headlessProfile(fixture: Page) {
    return fixture.evaluate(async () => {
        const { open, hash } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const [network] = await cache.values(IDBKeyRange.only(['device-sync-membership', 1])) as DeviceNetwork[];
            const [devices] = await cache.values(IDBKeyRange.only(['device-sync-devices', 1])) as {
                key: string; secret: string; kind?: string; networkId?: string; roster?: boolean;
            }[][];
            if (devices.length !== 1 || devices[0].kind !== 'headless') throw Error('Expected one Headless pairing');
            if (devices[0].networkId || devices[0].roster) throw Error('The original backup link must stay separate');
            const { key, secret } = devices[0];
            return {
                network,
                local: (await window.networkAdmission.device(cache)).publicKey,
                pairing: await hash(new TextEncoder().encode(JSON.stringify([key, secret])).buffer)
            };
        } finally { cache.db.close(); }
    });
}

async function checkInvitation(page: Page) {
    const qr = page.getByRole('img', { name: 'Private invitation code', exact: true });
    await expect(qr).toBeVisible();
    const pixels = await qr.evaluate(async (image: HTMLImageElement) => {
        await image.decode();
        const canvas = document.createElement('canvas');
        const width = canvas.width = image.clientWidth;
        const height = canvas.height = image.clientHeight;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0, width, height);
        return { width, height, data: Array.from(context.getImageData(0, 0, width, height).data) };
    });
    const text = decodeInvitation({ ...pixels, data: new Uint8ClampedArray(pixels.data) });
    if (!text) throw Error('The displayed invitation could not be scanned');
    // The QR itself must not disclose which network or role the device holds.
    expect(isTemporaryInvitation(text)).toBe(true);
    expect(JSON.parse(text)[0]).toBe('kwx4');
}

test('a legacy Headless pairing can create a Mesh and invite devices without replacing either identity', async ({ page }) => {
    const discovery = relay();
    await discovery.install(page.context());
    await openWithDirectory(page, 'legacy-headless');
    const fixture = await page.context().newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(fixture);
    await page.bringToFront();
    const original = await headlessProfile(fixture);
    expect(original.network).toMatchObject({ phase: 'joined', role: 'legacy' });
    const { add, scan, show } = meshSetup(page);
    await expect(add.or(show).or(scan)).toHaveCount(0);
    await expect(createMesh(page)).toHaveAccessibleDescription(/like your phone, to approve new members/);
    await expect(page.getByText('Only this device will stay linked to your existing Headless backup.',
        { exact: true })).toBeVisible();
    await expect(createMesh(page)).toBeInViewport({ ratio: 1 });

    // Only local, intercepted discovery may run once the browser goes online.
    await tab(page, 'Settings').click();
    await page.getByText('Advanced settings', { exact: true }).click();
    await page.getByLabel('Device discovery relays (wss://)').fill('wss://relay.example.test');
    await page.getByLabel('STUN servers (stun:)').fill('');
    await button(page, 'Save connection settings').click();
    await tab(page, 'Devices').click();
    await goOnline(page);
    await createMesh(page).click();

    async function checkOwner() {
        await expect(createMesh(page)).toHaveCount(0);
        await expect(page.getByRole('tabpanel').getByText('Device Sync · Deprecated', { exact: true })).toHaveCount(0);
        await expect(page.locator('.device-sync__role strong')).toHaveText('This device');
        await checkGroups(page, expectedGroups['legacy-headless']);
        await add.click();
        await expect(show).toBeEnabled();
        await expect(scan).toBeEnabled();
        const current = await headlessProfile(fixture);
        expect(current.local).toBe(original.local);
        expect(current.pairing).toBe(original.pairing);
        expect(current.network).toMatchObject({ phase: 'joined', role: 'owner', ownerKey: original.local });
        return current.network.networkId;
    }

    const networkId = await checkOwner();
    await show.click();
    await checkInvitation(page);
    await page.reload();
    await openMesh(page);
    await goOnline(page);
    expect(await checkOwner()).toBe(networkId);
    await show.click();
    await checkInvitation(page);
    expect([...discovery.addresses]).toEqual(['wss://relay.example.test/']);
    await fixture.close();
});

test('an existing Device Sync link has a deprecated shortcut without enabling Mesh or changing the link', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await simulateOffline(page);
    await page.goto('/next.html');
    const other = await page.context().newPage();
    await revisionFixture('admission', new URL(page.url()).origin)(other);
    await other.evaluate(async () => {
        const { open, nonce, signer } = window.revisionTest;
        const cache = await open('FilesCache');
        try {
            const peer = { key: (await signer()).publicKey, secret: nonce(), name: 'Old laptop' };
            await cache.edit(store => store.add([peer], ['device-sync-devices', 1]));
        } finally { cache.db.close(); }
    });
    const saved = () => other.evaluate(async () => {
        const cache = await window.revisionTest.open('FilesCache');
        try {
            const [network] = await cache.values(IDBKeyRange.only(['device-sync-membership', 1])) as DeviceNetwork[];
            const peers = await cache.values(IDBKeyRange.only(['device-sync-devices', 1]));
            return { role: network?.role, peers };
        } finally { cache.db.close(); }
    });
    const initial = await saved();
    await page.locator('#open-demo').click();
    await activateVaultUtility(page, 'Extensions');
    const row = button(page, 'Device Sync · Deprecated');
    await expect(row).toBeVisible();
    await expect(button(page, 'Mesh')).toHaveCount(1);
    expect(await saved()).toEqual(initial);
    await row.click();
    const mesh = await expectMeshHome(page);
    await checkSyncToggle(page, false);
    await expect(mesh.getByText('Old laptop', { exact: true })).toBeVisible();
    await expect(mesh.getByText('Device Sync · Deprecated', { exact: true })).toBeVisible();
    await button(page, 'Back to extensions').click();
    await expect(row).toBeFocused();
    expect(await saved()).toEqual({ ...initial, role: 'legacy' });
    await other.close();
});

test('the phone sidebar keeps Extensions accessible and distinguishes package versions from the host', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await page.locator('#open-demo').click();
    await button(page, 'Browse vault').click();
    const sidebar = page.getByRole('navigation', { name: 'Vault', exact: true });
    const extensions = sidebar.getByRole('button', { name: 'Extensions', exact: true });
    await expect(extensions).toBeInViewport({ ratio: 1 });
    await extensions.click();
    const list = page.getByRole('region', { name: 'Built-in extensions', exact: true });
    const versions = new Map([
        ['WebDAV', 'webdav'], ['Linked local file', 'linked-local-file'], ['Mesh', 'keewebx-mesh'],
        ['KeeWebX Connect', 'connect'], ['Themes', 'themes'], ['Languages', 'languages']
    ].map(([name, folder]) => {
        const manifest = resolve(__dirname, '../../extensions', folder, 'package.json');
        return [name, 'v' + JSON.parse(readFileSync(manifest, 'utf8')).version] as const;
    }));
    for (const [name, version] of versions) {
        const row = list.getByRole('button', { name, exact: true });
        await expect(row.locator('.kx-action-row__meta')).toHaveText(version);
        await expect(row).toHaveAccessibleDescription(new RegExp('^' + version.replaceAll('.', '\\.') + ' '));
    }
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const listing = list.getByRole('button', { name: 'Mesh', exact: true });
    await expect(list).toContainText('Built-in extensions update with KeeWebX and keep your settings.');
    await expect(button(page, 'Device Sync · Deprecated')).toHaveCount(0);
    await expect(listing).toHaveAttribute('aria-describedby', 'core.mesh-meta core.mesh-description');
    await expect(listing.locator('strong')).toHaveText('Mesh (Beta)');
    await expect(listing).toContainText('Your vaults stay on your devices.');
    await expect(listing).not.toHaveAttribute('aria-pressed');
    await listing.click();
    const mesh = await expectMeshHome(page);
    await checkSyncToggle(page, false);
    await tab(page, 'Settings').click();
    const settings = mesh.getByRole('tabpanel', { name: 'Settings', exact: true });
    await expect(settings).toContainText('Mesh (Beta) · ' + versions.get('Mesh') + ' · Bundled with KeeWebX ');
    const headless = settings.getByRole('complementary', { name: 'KeeWebX Headless' });
    await expect(headless).toBeVisible();
    const download = headless.getByRole('link', { name: 'Download Headless' });
    const guide = headless.getByRole('link', { name: 'Setup guide' });
    const release = (await download.getAttribute('href'))?.match(/^https:\/\/github\.com\/gynet\/KeeWebX\/releases\/tag\/(v[\w.-]+)$/);
    expect(release).toBeTruthy();
    await expect(guide).toHaveAttribute('href', 'https://github.com/gynet/KeeWebX/blob/' + release![1] + '/companions/headless/README.md');
    expect(await headless.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await button(page, 'Back to extensions').click();
    await expect(listing).toBeFocused();
    await expect(button(page, 'Installed')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.device-sync')).toHaveCount(0);
    await button(page, 'Back to vault').click();
    await expect(button(page, 'Browse vault')).toBeVisible();
});

test('Mesh returns through the installed list to the original Settings tab', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await simulateOffline(page);
    await page.goto('/next.html');
    await button(page, 'Settings').click();
    const saving = page.getByRole('tab', { name: 'Saving and content', exact: true });
    await saving.click();
    const shortcut = button(page, 'WebDAV settings');
    await shortcut.click();
    await button(page, 'Back to extensions').click();
    const listing = button(page, 'Mesh');
    await listing.click();
    await expectMeshHome(page);
    await button(page, 'Back to extensions').click();
    await expect(listing).toBeFocused();
    await button(page, 'Back to Settings').click();
    await expect(saving).toHaveAttribute('aria-selected', 'true');
    await expect(shortcut).toBeFocused();
});

test('the phone toolbar promotes Mesh and keeps Settings in More only while sync is enabled', async ({ page, hasTouch }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await simulateOffline(page);
    const { enabled } = await openSettings(page);
    await enabled.check();
    await backFromSyncPanel(page);
    const toolbar = page.getByRole('group', { name: 'Vault tools', exact: true });
    const mesh = toolbar.getByRole('button', { name: 'Mesh', exact: true });
    const more = toolbar.getByRole('button', { name: 'More', exact: true });
    const menu = toolbar.getByRole('group', { name: 'More', exact: true });
    await expect(mesh).toBeInViewport({ ratio: 1 });
    await expect(button(page, 'Settings')).toHaveCount(0);
    await expect(page.locator('#open-mesh')).toHaveCount(1);
    await expect(page.locator('#open-settings')).toHaveCount(1);
    await more.click();
    await expect(menu.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 });
    await button(page, 'Hide toolbar').click();
    await expect(toolbar).toHaveCount(0);
    await activateVaultUtility(page, 'Mesh', { touch: hasTouch });
    await expectMeshHome(page);
    await button(page, 'Back to vault').click();
    await expect(mesh).toBeFocused();

    await activateVaultUtility(page, 'Settings', { touch: hasTouch });
    await expect(page.getByRole('tab', { name: 'Appearance', exact: true })).toBeVisible();
    await button(page, 'Back to vault').click();
    await expect(more).toBeFocused();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await openSyncPanel(page, 'Devices');
    await enabled.uncheck();
    await backFromSyncPanel(page);
    await expect(mesh).toHaveCount(0);
    await expect(toolbar.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(toolbar.getByRole('button', { name: 'Database actions', exact: true })).toBeVisible();
    await expect(page.locator('#open-settings')).toHaveCount(1);
});

for (const width of [320, 1280]) {
    test(`Mesh opens directly from the vault and keeps local backups visible after locking at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await simulateOffline(page);
        const { db, enabled } = await openSettings(page);
        const { other } = await configuredDevices(page, db.getDefaultGroup().uuid.id);
        const lastSeen = await seedLastSeen(other);
        await other.close();
        await enabled.check();
        await backFromSyncPanel(page);
        const overview = await openMesh(page);
        const backups = group(page, 'Local backups');
        const expected = { 'Local backups': ['Studio', 'Tablet'] };
        await checkGroups(page, expected);
        await expect(backups.getByText('Version unknown', { exact: true })).toHaveCount(2);
        await expect(createMesh(page)).toHaveCount(0);
        const vaults = overview.getByRole('region', { name: 'Vaults', exact: true });
        await expect(backups.getByText('Studio', { exact: true })).toBeVisible();
        await expect(backups).toContainText('0 of 2 online');
        const time = backups.locator('time');
        await expect(time).toHaveCount(1);
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await expect(time).toContainText('Last seen ·');
        expect(await time.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await expect(vaults).toHaveCount(0);
        await checkSyncToggle(page, true);
        const options = button(page, 'Device options for Studio');
        await expect(options).toHaveAttribute('aria-expanded', 'false');
        await options.click();
        await expect(options).toHaveAttribute('aria-expanded', 'true');
        await button(page, 'Rename Studio').click();
        const editor = backups.getByLabel('Device name', { exact: true });
        await editor.fill('Discarded alias');
        await backups.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(editor).toHaveCount(0);
        await expect(backups.getByText('Studio', { exact: true })).toBeVisible();
        const tabletOptions = button(page, 'Device options for Tablet');
        await tabletOptions.click();
        await expect(options).toHaveAttribute('aria-expanded', 'false');
        await expect(button(page, 'Rename Studio')).toHaveCount(0);
        await expect(button(page, 'Rename Tablet')).toBeVisible();
        await tabletOptions.click();
        await expect(tabletOptions).toHaveAttribute('aria-expanded', 'false');
        await tab(page, 'Vaults').click();
        await checkSyncToggle(page, true);
        await expect(backups).toHaveCount(0);
        const tasks = vaults.getByRole('region', { name: 'Tasks', exact: true });
        await expect(tasks).toBeVisible();
        const details = tasks.getByRole('button', { name: 'Vault settings', exact: true });
        await expect(details).toHaveAttribute('aria-expanded', 'true');
        await expect(details).toHaveAccessibleDescription('Tasks Not shared');
        await expect(details).toHaveAttribute('title', 'Vault settings');
        const action = details.locator('.mesh-vault-action');
        await expect(action).toBeVisible();
        await expect(action.locator('svg')).toHaveCount(1);
        expect((await details.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await action.boundingBox())!.height).toBeLessThanOrEqual(32);
        await action.click();
        await expect(details).toHaveAttribute('aria-expanded', 'false');
        await expect(action).toBeVisible();
        if (width === 320) {
            const box = (await action.boundingBox())!;
            expect(box.width).toBeLessThanOrEqual(32);
            expect(box.x).toBeGreaterThan(width / 2);
            expect(box.x + box.width).toBeLessThanOrEqual(width);
        }
        await details.getByText(/^Tasks/).click();
        await expect(details).toHaveAttribute('aria-expanded', 'true');
        await tab(page, 'Settings').click();
        await checkSyncToggle(page, true);
        await expect(vaults).toHaveCount(0);
        await expect(overview.getByRole('button', { name: groupNames })).toHaveCount(0);
        await button(page, 'Back to vault').click();
        await expect(button(page, 'Mesh')).toBeFocused();

        // Opening from the directory must show the same devices and state as the toolbar.
        await openMeshFromExtensions(page);
        await expectMeshHome(page);
        await checkSyncToggle(page, true);
        const heading = button(page, 'Local backups');
        await expect(heading).toHaveAttribute('aria-expanded', 'true');
        await expect(backups.getByText('Headless node', { exact: true })).toHaveCount(2);
        await expect(backups.getByRole('combobox')).toHaveCount(0);
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await button(page, 'Back to extensions').click();
        await expect(button(page, 'Mesh')).toBeFocused();
        await button(page, 'Back to vault').click();
        await activateVaultUtility(page, 'Lock');
        const unlock = page.locator('#password');
        await unlock.fill('unfinished draft');
        await openMesh(page);
        await expect(unlock).toHaveCount(0);
        await checkGroups(page, expected);
        await expect(backups.getByText('Studio', { exact: true })).toBeVisible();
        await expect(backups.getByText('Tablet', { exact: true })).toBeVisible();
        await expect(time).toHaveAttribute('datetime', lastSeen);
        await checkEmptyVaults(page);
        await expect(overview.getByText('Tasks', { exact: true })).toHaveCount(0);
        await tab(page, 'Devices').click();
        await expect(backups.getByText('Studio', { exact: true })).toBeVisible();
        await button(page, 'Back').click();
        await expect(unlock).toBeVisible();
        await expect(unlock).toHaveValue('');
    });
}
