import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { connectionCacheMs, type ConnectionPath, type PathHint } from '../connection-cache';
import type { Presence } from '../member-state';
import type { Device } from '../store';
import { container } from './mesh-dom';

const membership = { networkId: 'mesh', ownerKey: 'owner', roster: true as const };
const node: Device = { ...membership, key: 'one', admission: 'a', name: 'Archive', secret: 'first', kind: 'headless' };
const laptop: Device = { ...membership, key: 'two', admission: 'b', name: 'Laptop', secret: 'second', kind: 'desktop' };
const backup: Device = { key: 'three', name: 'Mini', secret: 'third', kind: 'headless' };
const linked: Device = { key: 'four', name: 'Tablet', secret: 'fourth', kind: 'mobile' };
const online = new Set<string>();
const states = new Map<string, Presence>();
const paths = new Map<Device, ConnectionPath>();
const hints = new Map<Device, PathHint>();
const unconfirmed = new Set<string>();
const unsubscribe = mock(() => {});
const ownership = {
    canOffer: (device: Device) => device === laptop && online.has(device.key),
    offer: mock((_device: Device) => {}),
    accept: mock(() => {}),
    cancel: mock(() => {}),
    dismiss: mock(() => {})
};
const sightings = new Map<string, number>();
const revoke = mock(async (_device: Device) => {});
const sync = { config: { enabled: true }, revoke, retryDevice: mock((_key: string) => true), peerSessions: {
    status: (key: string) => states.get(key) ?? (online.has(key) ? 'online' : 'disconnected'),
    pendingConnections: mock((_device: Device) => false),
    connectionPath: (device: Device) => paths.get(device),
    recentPath: (device: Device) => hints.get(device),
    unconfirmed: (key: string) => unconfirmed.has(key),
    lastSeen: (device: Device) => sightings.get(device.key),
    onLastSeen: () => unsubscribe,
    ownership
} };
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('../headless-notification-settings', () => ({ HeadlessNotificationSettings: () => 'Backup notification settings' }));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text),
    currentLocale: () => 'en'
}));
const { Members, ThisDevice } = await import('../members');
const { OwnershipNotice, NetworkManagement } = await import('../ownership-ui');

let root: Element;
const props = {
    model: {} as AppModel, list: [node, laptop],
    selectedVaults: () => 0, removed() {}, failed() { throw Error('Unexpected update failure'); }
};
function show(extra: Partial<Parameters<typeof Members>[0]> = {}) {
    return act(() => render(h(Members, { ...props, ...extra }), root));
}
function management(owner = true, list = props.list) {
    return act(() => render(h(NetworkManagement, {
        owner, available: true, list, ownership, children: owner ? 'Dissolve network' : 'Leave network'
    }), root));
}
function toggle(label = 'Mesh members') {
    const control = button(label);
    if (!control) throw Error('Missing device group ' + label);
    return control;
}
function button(label: string) {
    return Array.from(root.getElementsByTagName('button')).find(el =>
        (el.getAttribute('aria-label') || el.textContent) === label);
}
async function click(label: string) {
    const action = button(label);
    if (!action) throw Error('Missing button ' + label);
    await act(() => action.click());
}
function memberList(label = 'Mesh members') {
    const id = toggle(label).getAttribute('aria-controls');
    const list = Array.from(root.getElementsByTagName('div')).find(el => el.getAttribute('id') === id);
    if (!list) throw Error('Missing member list');
    return list;
}

beforeEach(() => {
    root = container();
    online.clear();
    states.clear();
    paths.clear();
    hints.clear();
    unconfirmed.clear();
    sightings.clear();
    unsubscribe.mockClear();
    revoke.mockClear();
    sync.retryDevice.mockClear();
    sync.peerSessions.pendingConnections.mockReset().mockReturnValue(false);
    for (const action of [ownership.offer, ownership.accept, ownership.cancel, ownership.dismiss]) action.mockClear();
});
afterEach(() => act(() => render(null, root)));

function meta() {
    return Array.from(memberList().getElementsByTagName('span'))
        .filter(el => el.getAttribute('class') === 'mesh-member-meta').map(el => el.textContent);
}

function profiled(device: Device, name: string, clientType: NonNullable<Device['reportedProfile']>['clientType']): Device {
    return { ...device, name, proposedName: name, reportedProfile: {
        name, clientType, protocol: 1, revision: 2, clientKey: device.key, admission: device.admission ?? null,
        networkId: device.networkId!, ownerKey: device.ownerKey!, signature: 'verified', version: '1.2.3',
        capabilities: clientType === 'pwa' ? ['push.receive.v1'] : [], vapidPublicKey: null
    } };
}

test('roles come from membership and notification support does not imply presence', async () => {
    const phone = profiled({ ...membership, key: 'owner', secret: 'phone', name: '', kind: 'mobile' }, 'iPhone', 'pwa');
    const web = profiled(laptop, 'Firefox', 'web');
    const server = profiled(node, 'Mac mini', 'headless');
    const list = [phone, web, server];
    const options = { list, ownerKey: phone.key };
    online.add(web.key);
    paths.set(web, 'direct');
    await show(options);
    const headings = () => Array.from(memberList().getElementsByTagName('span'))
        .filter(el => el.getAttribute('class') === 'mesh-client-heading').map(el => el.textContent);
    const roles = () => Array.from(memberList().getElementsByTagName('span'))
        .filter(el => el.getAttribute('class') === 'mesh-client-role').map(el => el.textContent);
    expect(headings()[0]).toContain('iPhone · KeeWebX PWA');
    expect(headings()[1]).toContain('Firefox · KeeWebX Web');
    expect(headings()[2]).toContain('Mac mini · Headless');
    expect(roles()).toEqual(['Owner', 'Member', 'Headless']);
    expect(toggle().textContent).toContain('1 of 3 online');
    await click('Device options for iPhone');
    expect(root.textContent).toContain('Push support · Receive');
    expect(root.textContent).toContain('Connection · Not connected');
    expect(root.textContent).toContain('v1.2.3');
    expect(root.textContent).not.toContain('Backup notification settings');
    expect(button('Remove device')).toBeUndefined();
    await click('Device options for Mac mini');
    expect(root.textContent).toContain('Backup notification settings');
    await click('Device options for Firefox');
    expect(root.textContent).toContain('Push support · None reported');
    expect(root.textContent).toContain('Direct');
    expect(root.textContent).not.toContain('Push support · Receive');
    await show({ ...options, list: [phone, { ...web, name: 'Owner', alias: 'Owner' }, server] });
    expect(headings()[1]).toContain('Owner · KeeWebX Web');
    expect(roles()).toEqual(['Owner', 'Member', 'Headless']);
    expect(root.textContent).toContain('Reported name · Firefox');
    expect(toggle().textContent).toContain('1 of 3 online');
});

test('same-name clients have separate controls and a new admission cannot inherit a stale profile or menu', async () => {
    const first = profiled(laptop, 'Firefox', 'web');
    const other = profiled({ ...laptop, key: 'other', admission: 'z', secret: 'other' }, 'Firefox', 'web');
    const list = [first, other];
    const original = Object.getOwnPropertyDescriptor(globalThis, 'confirm');
    const confirm = mock(() => true);
    Object.defineProperty(globalThis, 'confirm', { configurable: true, value: confirm });
    try {
        await show({ list, owner: true });
        const label = 'Device options for Firefox · KeeWebX Web · other';
        const control = toggle(label);
        await click(label);
        expect(control.getAttribute('aria-expanded')).toBe('true');
        expect(toggle('Device options for Firefox · KeeWebX Web · two').getAttribute('aria-expanded')).toBe('false');
        expect(Array.from(root.getElementsByTagName('div')).some(el => el.getAttribute('id') ===
            control.getAttribute('aria-controls') && !el.hasAttribute('hidden'))).toBe(true);
        await click('Remove device');
        expect(revoke.mock.calls).toEqual([[other]]);
        expect(confirm).toHaveBeenCalledWith('Remove Firefox · KeeWebX Web · other from this network? Sharing and sync with this device will stop.');
        await show({ list: [first, { ...other, admission: 'new' }], owner: true });
        expect(button('Remove device')).toBeUndefined();
        await click('Device options for Firefox · Unknown client · other');
        expect(root.textContent).toContain('Push support · Not reported');
    } finally {
        if (original) Object.defineProperty(globalThis, 'confirm', original);
        else Reflect.deleteProperty(globalThis, 'confirm');
    }
});

test('each online member displays its own live route, never an earlier path', async () => {
    online.add(node.key);
    online.add(laptop.key);
    paths.set(node, 'direct');
    paths.set(laptop, 'relay');
    hints.set(laptop, { at: Date.now(), path: 'direct' });
    await show();
    expect(meta()[0]).toContain('Direct');
    expect(meta()[0]).not.toContain('Relay');
    expect(meta()[1]).toContain('Relay');
    expect(meta()[1]).not.toContain('Direct');
    paths.delete(laptop);
    await show();
    expect(meta()[1]).not.toMatch(/Direct|Relay/);
    expect(toggle().textContent).toContain('2 of 2 online');
});

test('recent paths expire at the original deadline while reconnecting without proving presence', async () => {
    using clock = deadlineClock();
    hints.set(node, { at: Date.now() - 1000, path: 'relay' });
    hints.set(laptop, { at: Date.now(), path: 'direct' });
    states.set(laptop.key, 'discovering');
    await show();
    expect(meta()[0]).toContain('Last connection · Relay');
    expect(meta()[1]).toContain('Last connection · Direct');
    expect(toggle().textContent).toContain('0 of 2 online');
    clock.advance(connectionCacheMs - 1001);
    states.set(node.key, 'connecting');
    await show();
    expect(meta()[0]).toContain('Last connection · Relay');
    await act(() => clock.advance(1));
    expect(meta()[0]).not.toContain('Relay');
    expect(meta()[1]).toContain('Last connection · Direct');
    await act(() => clock.advance(1000));
    expect(memberList().textContent).not.toContain('Last connection');
    expect(toggle().textContent).toContain('0 of 2 online');
});

test('a missed manual reply removes the online indicator and route until a late acknowledgement', async () => {
    online.add(node.key);
    online.add(laptop.key);
    paths.set(node, 'relay');
    paths.set(laptop, 'direct');
    hints.set(node, { at: Date.now(), path: 'direct' });
    unconfirmed.add(node.key);
    const indicators = () => Array.from(memberList().getElementsByTagName('small'))
        .map(el => el.getAttribute('data-presence'));
    await show();
    expect(toggle().textContent).toContain('1 of 2 online');
    expect(indicators()).toEqual(['unconfirmed', 'online']);
    expect(memberList().textContent).toContain('No reply yet');
    expect(meta()[0]).not.toMatch(/Direct|Relay/);
    expect(meta()[1]).toContain('Direct');
    unconfirmed.clear();
    await show();
    expect(toggle().textContent).toContain('2 of 2 online');
    expect(indicators()).toEqual(['online', 'online']);
    expect(memberList().textContent).not.toContain('No reply yet');
    expect(meta()[0]).toContain('Relay');
});

test('paused, offline and failed states never reveal cached or active paths', async () => {
    for (const device of [node, laptop]) {
        unconfirmed.add(device.key);
        paths.set(device, 'direct');
        hints.set(device, { at: Date.now(), path: 'relay' });
    }
    states.set(node.key, 'offline');
    states.set(laptop.key, 'paused');
    await show();
    expect(memberList().textContent).toContain('offline');
    expect(memberList().textContent).toContain('paused');
    expect(memberList().textContent).not.toMatch(/No reply yet|Direct|Relay/);
    unconfirmed.clear();
    states.set(node.key, 'failed');
    await show();
    expect(memberList().textContent).not.toMatch(/Direct|Relay/);
    expect(toggle().textContent).toContain('0 of 2 online');
});

test('the network owner sees pending Headless delivery separately from online status', async () => {
    const hint = 'Keep Mesh open until this device receives the new member connections.';
    const list = [node, laptop, backup];
    online.add(node.key);
    sync.peerSessions.pendingConnections.mockReturnValue(true);
    await show({ list, owner: false });
    expect(root.textContent).not.toContain(hint);
    await show({ list, owner: true });
    expect(memberList().textContent).toContain(hint);
    expect(memberList('Local backups').textContent).not.toContain(hint);
    expect(sync.peerSessions.pendingConnections.mock.calls).toEqual([[node]]);
    expect(toggle().textContent).toContain('1 of 2 online');
    sync.peerSessions.pendingConnections.mockReturnValue(false);
    await show({ list, owner: true });
    expect(root.textContent).not.toContain(hint);
    expect(toggle().textContent).toContain('1 of 2 online');
});

test('a member can retry only the unavailable node without managing the network', async () => {
    unconfirmed.add(node.key);
    await show({ owner: false, ownerKey: laptop.key });
    await click('Device options for Archive');
    await click('Retry connection');
    expect(sync.retryDevice.mock.calls).toEqual([[node.key]]);
    expect(revoke).not.toHaveBeenCalled();
    online.add(node.key);
    await show({ owner: false, ownerKey: laptop.key });
    expect(button('Retry connection')).toBeUndefined();
});

test('the local name is visible to other devices while an alias is local to the browser', async () => {
    await act(() => render(h(ThisDevice, { model: props.model }), root));
    await click('Rename this device');
    expect(root.textContent).toContain('Other devices can see this name.');
    await show();
    await click('Device options for Laptop');
    await click('Rename Laptop');
    expect(root.textContent).toContain('This label stays in this browser.');
});

test('a collapsed list continues to report presence and reveals the next member', async () => {
    await show();
    await click('Mesh members');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(memberList().hasAttribute('hidden')).toBe(true);
    expect(toggle().textContent).toContain('0 of 2 online');
    online.add(node.key);
    await show();
    expect(toggle().textContent).toContain('1 of 2 online');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    await show({ justAdded: true });
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(memberList().hasAttribute('hidden')).toBe(false);
    await act(() => toggle().click());
    await show({ justAdded: true });
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
});

test('the device list opens by default and separates reported versions, roster version and names', async () => {
    await show({ version: device => device === node ? '0.5.0-beta.7' : undefined });
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    const list = memberList();
    expect(Array.from(list.getElementsByTagName('strong'), item => item.textContent)).toEqual(['Archive', 'Laptop']);
    expect(list.textContent).toContain('v0.5.0-beta.7');
    expect(list.textContent).toContain('Version unknown');
    expect(list.textContent).not.toContain('Member list version');
    await show({ rosterVersion: 7 });
    expect(list.textContent).toContain('Member list version · 7');
    await act(() => toggle().click());
    expect(list.hasAttribute('hidden')).toBe(true);
    await show({ rosterVersion: 8 });
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    await act(() => render(null, root));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
});

test('device and extension releases stay separate, with unknown Mesh versions only in browser details', async () => {
    const options = { version: () => '0.5.0-beta.8' };
    await show({ ...options, meshVersion: () => '1.2.3' });
    const list = memberList();
    const labels = (name: string) => Array.from(list.getElementsByTagName('span'))
        .filter(el => el.getAttribute('class') === name).map(el => el.textContent);
    expect(labels('mesh-device-version')).toEqual(['v0.5.0-beta.8', 'v0.5.0-beta.8']);
    expect(labels('mesh-extension-version')).toEqual(['v1.2.3']);
    expect(list.textContent).toContain('KeeWebX v0.5.0-beta.8');
    expect(list.textContent).toContain('Mesh v1.2.3');
    await show(options);
    expect(labels('mesh-extension-version')).toEqual([]);
    await click('Device options for Archive');
    expect(labels('mesh-extension-version')).toEqual([]);
    await click('Device options for Laptop');
    expect(labels('mesh-extension-version')).toEqual(['Version unknown']);
    await click('Device options for Laptop');
    expect(labels('mesh-extension-version')).toEqual([]);
});

test('the device list shows a different reported name only in device details and the alias editor', async () => {
    const list = [{ ...laptop, alias: 'Laptop', proposedName: 'Work Mac' }, node];
    await show({ list });
    expect(root.textContent).not.toContain('Work Mac');
    await click('Device options for Laptop');
    expect(root.textContent).toContain('Reported name · Work Mac');
    expect(Array.from(memberList().getElementsByTagName('strong'), item => item.textContent)).toEqual(['Laptop', 'Archive']);
    await click('Rename Laptop');
    expect(root.textContent).toContain('Reported name · Work Mac');
    await click('Cancel');
    await show({ list: [{ ...laptop, alias: 'Laptop', proposedName: 'Laptop' }, node] });
    expect(root.textContent).not.toContain('Reported name');
    await show({ list: [{ ...laptop, proposedName: 'Laptop' }, node] });
    expect(root.textContent).not.toContain('Reported name');
    await show({ list });
    await click('Device options for Laptop');
    expect(root.textContent).not.toContain('Work Mac');
});

test('a Headless member can be renamed, only browsers offer editable type labels', async () => {
    await show({ justAdded: true });
    const list = memberList();
    expect(list.getElementsByTagName('select')).toHaveLength(0);
    await click('Device options for Laptop');
    const selects = list.getElementsByTagName('select');
    expect(selects.length).toBe(1);
    expect(selects[0].getAttribute('aria-label')).toBe('Device type for Laptop');
    expect(Array.from(selects[0].getElementsByTagName('option'), item => item.getAttribute('value')))
        .toEqual(['', 'desktop', 'mobile']);
    expect(list.textContent).toContain('Headless node');
    await click('Device options for Archive');
    expect(list.getElementsByTagName('select')).toHaveLength(0);
    await click('Rename Archive');
    expect(list.getElementsByTagName('input').length).toBe(1);
});

test('contact times are visible for offline devices and in an online device’s details', async () => {
    sightings.set(laptop.key, Date.UTC(2026, 0, 2, 3, 4));
    await show();
    const times = () => memberList().getElementsByTagName('time');
    expect(times()).toHaveLength(1);
    expect(times()[0].textContent).toContain('Last seen');
    expect(toggle().textContent).toContain('0 of 2 online');
    online.add(laptop.key);
    await show();
    expect(times()).toHaveLength(0);
    await click('Device options for Laptop');
    expect(times()).toHaveLength(1);
    await click('Device options for Archive');
    expect(times()).toHaveLength(0);
});

test('device options keep the destination count and unsaved rename local to the selected device', async () => {
    await show({ selectedVaults: key => key === node.key ? 2 : 0 });
    const count = 'Open vaults using this device for storage · 2';
    const list = memberList();
    expect(list.textContent).not.toContain(count);
    await click('Device options for Archive');
    expect(list.textContent).toContain(count);
    await click('Rename Archive');
    expect(list.getElementsByTagName('input')).toHaveLength(1);
    await click('Device options for Laptop');
    expect(list.textContent).not.toContain(count);
    expect(list.getElementsByTagName('input')).toHaveLength(0);
    expect(button('Rename Laptop')).toBeDefined();
    expect(button('Rename Archive')).toBeUndefined();
    await click('Device options for Archive');
    expect(list.textContent).toContain(count);
    expect(list.getElementsByTagName('input')).toHaveLength(0);
});

test('member, backup and legacy groups count their own contacts and keep one device menu open', async () => {
    online.add(backup.key);
    online.add(linked.key);
    const list = [backup, node, linked, laptop];
    await show({ list, rosterVersion: 9 });
    const headings = Array.from(root.getElementsByTagName('section'), item => item.getAttribute('aria-label'));
    expect(headings).toEqual(['Mesh members', 'Local backups', 'Linked devices']);
    expect(toggle().textContent).toContain('0 of 2 online');
    expect(toggle('Local backups').textContent).toContain('1 of 1 online');
    expect(toggle('Linked devices').textContent).toContain('1 of 1 online');
    expect(memberList().textContent).toContain('Member list version · 9');
    expect(memberList().textContent).not.toContain('Backs up this device only · Not a Mesh member');
    expect(memberList('Local backups').textContent).toContain('Backs up this device only · Not a Mesh member');
    expect(memberList('Local backups').textContent).not.toContain('Member list version');
    expect(memberList('Linked devices').textContent).not.toContain('Member list version');
    await click('Device options for Mini');
    expect(button('Rename Mini')).toBeDefined();
    expect(memberList('Local backups').getElementsByTagName('select')).toHaveLength(0);
    await click('Device options for Tablet');
    expect(button('Rename Mini')).toBeUndefined();
    expect(button('Rename Tablet')).toBeDefined();
    await click('Local backups');
    await show({ list, justAdded: true });
    expect(toggle('Local backups').getAttribute('aria-expanded')).toBe('false');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    await act(() => render(null, root));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
});

test('a standalone backup never appears as a Mesh member or a linked browser', async () => {
    await show({ list: [backup] });
    expect(button('Mesh members')).toBeUndefined();
    expect(button('Linked devices')).toBeUndefined();
    expect(toggle('Local backups').textContent).toContain('0 of 1 online');
    await click('Device options for Mini');
    await click('Rename Mini');
    expect(memberList('Local backups').getElementsByTagName('input')).toHaveLength(1);
});

test('a non-owner can disconnect just their own offline backup after confirmation', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'confirm');
    const confirm = mock((_message: string) => false);
    const removed = mock((_device: Device) => {});
    const failed = mock(() => {});
    Object.defineProperty(globalThis, 'confirm', { configurable: true, value: confirm });
    try {
        await show({ list: [node, laptop, backup], owner: false, ownerKey: laptop.key, removed, failed });
        await click('Device options for Archive');
        expect(button('Remove device')).toBeUndefined();
        expect(button('Disconnect backup')).toBeUndefined();
        await click('Device options for Mini');
        expect(button('Remove device')).toBeUndefined();
        await click('Disconnect backup');
        expect(confirm).toHaveBeenCalledWith('Disconnect Mini from this device only? Existing backups will be kept.');
        expect(revoke).not.toHaveBeenCalled();
        expect(removed).not.toHaveBeenCalled();
        confirm.mockImplementation(() => true);
        revoke.mockRejectedValueOnce(new Error('Stale device'));
        await click('Disconnect backup');
        expect(failed).toHaveBeenCalledTimes(1);
        expect(removed).not.toHaveBeenCalled();
        await click('Disconnect backup');
        expect(revoke).toHaveBeenCalledTimes(2);
        expect(revoke).toHaveBeenCalledWith(backup);
        expect(removed).toHaveBeenCalledTimes(1);
        expect(removed).toHaveBeenCalledWith(backup);
    } finally {
        if (original) Object.defineProperty(globalThis, 'confirm', original);
        else Reflect.deleteProperty(globalThis, 'confirm');
    }
});

test('a local backup does not block an ownership offer to an online Mesh member', async () => {
    online.add(laptop.key);
    await show({ list: [backup, laptop], owner: true });
    await click('Device options for Mini');
    expect(button('Transfer ownership to Mini')).toBeUndefined();
    expect(button('Remove device')).toBeUndefined();
    expect(button('Disconnect backup')).toBeDefined();
    await click('Device options for Laptop');
    expect(button('Remove device')).toBeDefined();
    expect(button('Disconnect backup')).toBeUndefined();
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    await management(true, [backup, laptop]);
    expect(button('Transfer ownership to Mini')).toBeUndefined();
    await click('Transfer ownership to Laptop');
    await click('Send offer');
    expect(ownership.offer).toHaveBeenCalledTimes(1);
    expect(ownership.offer).toHaveBeenCalledWith(laptop);
});

test('network management allows only an owner to make an explicit offer to an eligible device', async () => {
    const options = { owner: true, justAdded: true };
    online.add(node.key);
    await show(options);
    await click('Device options for Archive');
    expect(button('Transfer ownership to Archive')).toBeUndefined();
    await click('Device options for Laptop');
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    online.add(laptop.key);
    await management();
    await click('Transfer ownership to Laptop');
    expect(root.textContent).toContain('Transfer network ownership to Laptop?');
    expect(root.textContent).toContain('Once Laptop accepts, you’ll review join requests there. This device becomes a regular member.');
    expect(root.textContent).toContain('Vault ownership stays the same.');
    await click('Cancel');
    expect(button('Send offer')).toBeUndefined();
    await click('Transfer ownership to Laptop');
    online.delete(laptop.key);
    await management();
    expect(button('Send offer')).toBeUndefined();
    online.add(laptop.key);
    await management();
    expect(button('Send offer')).toBeUndefined();
    expect(ownership.offer).not.toHaveBeenCalled();
    await click('Transfer ownership to Laptop');
    await click('Send offer');
    expect(ownership.offer).toHaveBeenCalledTimes(1);
    expect(ownership.offer).toHaveBeenCalledWith(laptop);
    await management(false);
    expect(root.textContent).toContain('Leave network');
    expect(root.textContent).not.toContain('Transfer network ownership');
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    await show({ ...options, owner: false, ownerKey: laptop.key });
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    const labels = Array.from(memberList().getElementsByTagName('span'))
        .filter(el => el.getAttribute('data-owner') === 'true');
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toBe('Owner');
    expect(labels[0].parentNode?.parentNode?.textContent).toContain('Laptop');
});

type Transfer = NonNullable<Parameters<typeof OwnershipNotice>[0]['ownership']['state']>;
function notice(kind?: Transfer['kind']) {
    return act(() => render(h(OwnershipNotice, {
        list: props.list, ownership: { ...ownership, state: kind && { kind, peerKey: laptop.key } }
    }), root));
}

test('transfer prompts work without expanding members or opening a vault and cannot cancel after acceptance', async () => {
    await notice();
    expect(root.getElementsByTagName('section')).toHaveLength(0);
    await notice('offering');
    expect(root.textContent).toContain('Waiting for Laptop');
    await click('Cancel transfer');
    expect(ownership.cancel).toHaveBeenCalledTimes(1);
    await notice('incoming');
    expect(root.textContent).toContain('Laptop wants this device to become the network owner.');
    expect(root.textContent).toContain('open KeeWebX on this device to approve new members');
    expect(root.textContent).toContain('Vault ownership stays the same.');
    expect(button('Cancel transfer')).toBeUndefined();
    await click('Decline');
    expect(ownership.cancel).toHaveBeenCalledTimes(2);
    expect(ownership.accept).not.toHaveBeenCalled();
    await notice('incoming');
    await click('Accept ownership');
    expect(ownership.accept).toHaveBeenCalledTimes(1);
    await notice('accepted');
    expect(root.textContent).toContain('Waiting for confirmation');
    expect(root.getElementsByTagName('button')).toHaveLength(0);
});

test('completed and unsuccessful transfers have distinct, dismissible outcomes', async () => {
    for (const [kind, text] of [
        ['declined', 'declined'], ['expired', 'expired'], ['failed', 'Could not transfer'],
        ['complete', 'Network ownership transferred.']
    ] as const) {
        await notice(kind);
        expect(root.textContent).toContain(text);
        expect(root.getElementsByTagName('button')).toHaveLength(1);
        await click('Dismiss');
    }
    expect(ownership.dismiss).toHaveBeenCalledTimes(4);
    expect(ownership.cancel).not.toHaveBeenCalled();
});
