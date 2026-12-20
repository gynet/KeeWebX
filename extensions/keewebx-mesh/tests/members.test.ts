import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { Device } from '../store';
import { container } from './mesh-dom';

const node: Device = { key: 'one', name: 'Archive', secret: 'first', kind: 'headless' };
const laptop: Device = { key: 'two', name: 'Laptop', secret: 'second', kind: 'desktop' };
const online = new Set<string>();
const unsubscribe = mock(() => {});
const sync = { peerSessions: { lastSeen: () => undefined, onLastSeen: () => unsubscribe } };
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

let root: Element;
const props = {
    model: {} as AppModel, list: [node, laptop],
    selectedVaults: () => 0, removed() {}, failed() { throw Error('Unexpected update failure'); }
};
function show(extra: Partial<Parameters<typeof Members>[0]> = {}) {
    return act(() => render(h(Members, { ...props, ...extra }), root));
}
function toggle() { return root.getElementsByTagName('button')[0]; }
function memberList() {
    const id = toggle().getAttribute('aria-controls');
    const list = Array.from(root.getElementsByTagName('div')).find(el => el.getAttribute('id') === id);
    if (!list) throw Error('Missing member list');
    return list;
}

beforeEach(() => {
    root = container();
    online.clear();
    unsubscribe.mockClear();
});
afterEach(() => act(() => render(null, root)));

test('settings collapse members but continue to report presence and reveal the next pairing', async () => {
    await show();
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

test('the overview opens by default and separates reported versions, roster version and names', async () => {
    await show({ compact: true, version: device => device === node ? '0.5.0-beta.7' : undefined });
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    const list = memberList();
    expect(Array.from(list.getElementsByTagName('strong'), item => item.textContent)).toEqual(['Archive', 'Laptop']);
    expect(list.textContent).toContain('v0.5.0-beta.7');
    expect(list.textContent).toContain('Version unknown');
    expect(list.textContent).not.toContain('Member list version');
    await show({ compact: true, rosterVersion: 7 });
    expect(list.textContent).toContain('Member list version · 7');
    await act(() => toggle().click());
    expect(list.hasAttribute('hidden')).toBe(true);
    await show({ compact: true, rosterVersion: 8 });
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    await act(() => render(null, root));
    expect(unsubscribe).toHaveBeenCalledTimes(1);
});

test('a legacy Headless node can be renamed, only browsers offer editable type labels', async () => {
    await show({ justPaired: true });
    const list = memberList();
    const selects = list.getElementsByTagName('select');
    expect(selects.length).toBe(1);
    expect(selects[0].getAttribute('aria-label')).toBe('Device type for Laptop');
    expect(Array.from(selects[0].getElementsByTagName('option'), item => item.getAttribute('value')))
        .toEqual(['', 'desktop', 'mobile']);
    expect(list.textContent).toContain('Headless node');
    const buttons = Array.from(list.getElementsByTagName('button'));
    const rename = buttons.find(item => item.getAttribute('aria-label') === 'Rename Archive');
    if (!rename) throw Error('Headless rename action missing');
    await act(() => rename.click());
    expect(list.getElementsByTagName('input').length).toBe(1);
});
