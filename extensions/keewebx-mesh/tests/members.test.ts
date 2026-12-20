import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { Device } from '../store';
import { container } from './mesh-dom';

const node: Device = { key: 'one', name: 'Archive', secret: 'first', kind: 'headless' };
const laptop: Device = { key: 'two', name: 'Laptop', secret: 'second', kind: 'desktop', roster: true };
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
const sync = { peerSessions: {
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
const { Members } = await import('../members');
const { OwnershipNotice } = await import('../ownership-ui');

let root: Element;
const props = {
    model: {} as AppModel, list: [node, laptop],
    selectedVaults: () => 0, removed() {}, failed() { throw Error('Unexpected update failure'); }
};
function show(extra: Partial<Parameters<typeof Members>[0]> = {}) {
    return act(() => render(h(Members, { ...props, ...extra }), root));
}
function toggle() { return root.getElementsByTagName('button')[0]; }
function button(label: string) {
    return Array.from(root.getElementsByTagName('button')).find(el =>
        (el.getAttribute('aria-label') || el.textContent) === label);
}
async function click(label: string) {
    const action = button(label);
    if (!action) throw Error('Missing button ' + label);
    await act(() => action.click());
}
function memberList() {
    const id = toggle().getAttribute('aria-controls');
    const list = Array.from(root.getElementsByTagName('div')).find(el => el.getAttribute('id') === id);
    if (!list) throw Error('Missing member list');
    return list;
}

beforeEach(() => {
    root = container();
    online.clear();
    sightings.clear();
    unsubscribe.mockClear();
    for (const action of [ownership.offer, ownership.accept, ownership.cancel, ownership.dismiss]) action.mockClear();
});
afterEach(() => act(() => render(null, root)));

test('a collapsed list continues to report presence and reveals the next pairing', async () => {
    await show();
    await click('Paired devices');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(memberList().hasAttribute('hidden')).toBe(true);
    expect(toggle().textContent).toContain('0 of 2 online');
    online.add(node.key);
    await show();
    expect(toggle().textContent).toContain('1 of 2 online');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    await show({ justPaired: true });
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(memberList().hasAttribute('hidden')).toBe(false);
    await act(() => toggle().click());
    await show({ justPaired: true });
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

test('a legacy Headless node can be renamed, only browsers offer editable type labels', async () => {
    await show({ justPaired: true });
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

test('a retained backup pairing cannot be handed to another owner', async () => {
    online.add(laptop.key);
    await show({ owner: true });
    expect(root.textContent).toContain('Paired with this device only');
    await click('Device options for Laptop');
    expect(button('Transfer ownership to Laptop')).toBeUndefined();
    expect(root.textContent).toContain('Ownership transfer requires all paired devices to be Mesh members.');
    expect(ownership.offer).not.toHaveBeenCalled();
});

test('the device list requires an explicit offer to an eligible device', async () => {
    const options = { owner: true, justPaired: true, list: [{ ...node, roster: true as const }, laptop] };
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
    expect(root.textContent).toContain('regular member only after the other device accepts');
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
