import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { Device } from '../store';
import { container } from './mesh-dom';

const membership = { networkId: 'mesh', ownerKey: 'owner', roster: true as const };
const node: Device = { ...membership, key: 'one', admission: 'a', name: 'Archive', secret: 'first', kind: 'headless' };
const laptop: Device = { ...membership, key: 'two', admission: 'b', name: 'Laptop', secret: 'second', kind: 'desktop' };
const backup: Device = { key: 'three', name: 'Mini', secret: 'third', kind: 'headless' };
const linked: Device = { key: 'four', name: 'Tablet', secret: 'fourth', kind: 'mobile' };
const online = new Set<string>();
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
const sync = { revoke, retryDevice: mock((_key: string) => true), peerSessions: {
    pendingConnections: mock((_device: Device) => false),
    lastSeen: (device: Device) => sightings.get(device.key),
    onLastSeen: () => unsubscribe,
    ownership
} };
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('../vault-status', () => ({
    nodePresence: (_: AppModel, key: string) => online.has(key) ? 'online' : 'disconnected',
    statusLabel: (value: string) => value,
    deviceName: (device: Device) => device.name
}));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text),
    currentLocale: () => 'en'
}));
const { Members, ThisDevice } = await import('../members');
const { OwnershipNotice } = await import('../ownership-ui');

let root: Element;
const props = {
    model: {} as AppModel, list: [node, laptop],
    selectedVaults: () => 0, removed() {}, failed() { throw Error('Unexpected update failure'); }
};
function show(extra: Partial<Parameters<typeof Members>[0]> = {}) {
    return act(() => render(h(Members, { ...props, ...extra }), root));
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
    sightings.clear();
    unsubscribe.mockClear();
    revoke.mockClear();
    sync.retryDevice.mockClear();
    sync.peerSessions.pendingConnections.mockReset().mockReturnValue(false);
    for (const action of [ownership.offer, ownership.accept, ownership.cancel, ownership.dismiss]) action.mockClear();
});
afterEach(() => act(() => render(null, root)));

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
    await click('Transfer ownership to Laptop');
    await click('Send offer');
    expect(ownership.offer).toHaveBeenCalledTimes(1);
    expect(ownership.offer).toHaveBeenCalledWith(laptop);
});

test('the device list requires an explicit offer to an eligible device', async () => {
    const options = { owner: true, justAdded: true };
    online.add(node.key);
    await show(options);
    await click('Device options for Archive');
    expect(button('Transfer ownership to Archive')).toBeUndefined();
    await click('Device options for Laptop');
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    online.add(laptop.key);
    await show(options);
    await click('Transfer ownership to Laptop');
    expect(root.textContent).toContain('Transfer network ownership to Laptop?');
    expect(root.textContent).toContain('Once Laptop accepts, you’ll review join requests there. This device becomes a regular member.');
    expect(root.textContent).toContain('Vault ownership stays the same.');
    await click('Cancel');
    expect(button('Send offer')).toBeUndefined();
    await click('Transfer ownership to Laptop');
    online.delete(laptop.key);
    await show(options);
    expect(button('Send offer')).toBeUndefined();
    online.add(laptop.key);
    await show(options);
    expect(button('Send offer')).toBeUndefined();
    expect(ownership.offer).not.toHaveBeenCalled();
    await click('Transfer ownership to Laptop');
    await click('Send offer');
    expect(ownership.offer).toHaveBeenCalledTimes(1);
    expect(ownership.offer).toHaveBeenCalledWith(laptop);
    await show({ ...options, owner: false, ownerKey: laptop.key });
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    const labels = Array.from(memberList().getElementsByTagName('span'))
        .filter(el => el.getAttribute('class') === 'mesh-member-owner');
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toBe('Network owner');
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
