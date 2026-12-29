import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { container } from './mesh-dom';

const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const sample = 'KeeWebX test · Mesh test\n2026-01-01T00:00:00Z discovery online';
const updated = sample + '\n2026-01-01T00:00:05Z direct';
const logs = new Set<() => void>(), paths = new Set<() => void>();
const subscribe = (listeners: Set<() => void>) => (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};
const writeText = mock(async (_text: string) => {});
const select = mock(() => {});
let root: Element, text: string;
let route: 'idle' | 'direct';
function publish(value: string) {
    text = value;
    logs.forEach(listener => listener());
}
mock.module('../connection-log', () => ({
    connectionLog: { summary: () => text, clear: () => publish(''), subscribe: subscribe(logs) }
}));
mock.module('@keewebx/p2p/browser', () => ({
    discoveryRelayHealth: (url: string) => url.includes('slow') ? 'rate_limited' : 'rejected',
    rtcDiagnostics: {
        snapshot: () => ({ route, discovery: 'online', webrtc: true, local: 'host', remote: 'host' }),
        subscribe: subscribe(paths)
    }
}));
mock.module('app/i18n', () => ({ t: (key: string) => key }));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
const { NetworkDiagnostics } = await import('../network-diagnostics');

function button(name: string) {
    const item = Array.from(root.getElementsByTagName('button')).find(el => el.textContent === name);
    if (!item) throw Error('Missing button ' + name);
    return item;
}
function toggle(open: boolean) {
    const panel = root.getElementsByTagName('details')[0];
    return act(() => { panel.open = open; panel.dispatchEvent(new Event('toggle')); });
}
const fields = () => root.getElementsByTagName('textarea');
const click = (name: string) => act(async () => { button(name).click(); });

beforeEach(async () => {
    text = sample;
    route = 'idle';
    select.mockClear();
    writeText.mockClear();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
    root = container();
    // The XML fixture needs the native textarea properties used by Preact.
    const doc = root.ownerDocument!;
    const create = doc.createElementNS.bind(doc);
    doc.createElementNS = (namespace, tag) => {
        const el = create(namespace, tag);
        if (tag === 'textarea') Object.assign(el, { value: '', readOnly: false, focus() {}, select });
        return el;
    };
    await act(() => render(h(NetworkDiagnostics, { turnAllowed: true, relays: ['wss://slow.test/private', 'wss://other.test'] }), root));
});
afterEach(async () => {
    await act(() => render(null, root));
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
});

test('opening discovery alone never reports a device path and collapsed diagnostics release subscriptions', async () => {
    expect(root.textContent).toBe('Network diagnostics');
    expect(logs.size).toBe(0);
    await toggle(true);
    expect(logs.size).toBe(1);
    expect(paths.size).toBe(1);
    expect(root.getElementsByTagName('dt')[1].textContent).toBe('Discovery service');
    expect(root.getElementsByTagName('dd')[1].textContent).toBe('Connected');
    expect(root.textContent).toContain('No active connection');
    expect(root.textContent).toContain('Discovery relay');
    expect(root.textContent).not.toContain('slow.test');
    expect(root.textContent).not.toContain('/private');
    expect(root.textContent).toContain('Rate limited');
    expect(root.textContent).toContain('Rejected');
    expect(root.textContent).toContain('check Connection path and the Devices tab');
    await act(() => { route = 'direct'; paths.forEach(listener => listener()); });
    expect(root.textContent).toContain('Connected directly');
    await toggle(false);
    expect(logs.size).toBe(0);
    expect(paths.size).toBe(0);
});

test('copy works without expanding the log, and clearing removes the preview and copy status', async () => {
    text = '';
    await toggle(true);
    expect(root.textContent).toContain('No connection events yet.');
    expect(root.textContent).toContain('Nothing is uploaded automatically.');
    await act(() => publish(sample));
    expect(button('View log').getAttribute('aria-expanded')).toBe('false');
    expect(fields()).toHaveLength(0);
    await click('Copy log');
    expect(writeText).toHaveBeenCalledWith(sample);
    expect(root.textContent).toContain('Diagnostics copied');
    expect(fields()).toHaveLength(0);
    await click('View log');
    expect(fields()[0].value).toBe(sample);
    await click('Clear log');
    expect(text).toBe('');
    expect(fields()).toHaveLength(0);
    expect(root.textContent).toContain('No connection events yet.');
    expect(root.textContent).not.toContain('Diagnostics copied');
});

test('a rejected copy selects a stable, read-only snapshot until the user refreshes it', async () => {
    writeText.mockRejectedValueOnce(Error('blocked'));
    await toggle(true);
    await click('Copy log');
    const field = fields()[0];
    expect(field.value).toBe(sample);
    expect(field.readOnly).toBe(true);
    expect(root.textContent).toContain('copy it manually');
    expect(select).toHaveBeenCalledTimes(1);
    await act(() => publish(updated));
    expect(fields()[0]).toBe(field);
    expect(field.value).toBe(sample);
    expect(select).toHaveBeenCalledTimes(1);
    await click('Copy log');
    expect(writeText).toHaveBeenLastCalledWith(sample);
    await click('Refresh logs');
    expect(field.value).toBe(updated);
    await click('Hide log');
    expect(fields()).toHaveLength(0);
    await click('Copy log');
    expect(writeText).toHaveBeenLastCalledWith(updated);
});

test('browsers without clipboard support still offer manual copy', async () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    await toggle(true);
    await click('Copy log');
    expect(fields()[0].value).toBe(sample);
    expect(select).toHaveBeenCalledTimes(1);
});

test('expired events cannot be opened or copied after an idle period without new events', async () => {
    await toggle(true);
    for (const name of ['View log', 'Copy log']) {
        await act(() => publish(sample));
        text = ''; // Expiration is applied when the next summary is read.
        await click(name);
        expect(fields()).toHaveLength(0);
        expect(root.textContent).toContain('No connection events yet.');
    }
    expect(writeText).not.toHaveBeenCalled();
});

for (const action of ['clear', 'close']) {
    test('a late clipboard rejection cannot restore old text after ' + action, async () => {
        let reject!: () => void;
        writeText.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
        await toggle(true);
        await click('Copy log');
        expect(button('Copy log').hasAttribute('disabled')).toBe(true);
        if (action === 'clear') await click('Clear log');
        else await toggle(false);
        await act(() => publish(updated));
        if (action === 'close') await toggle(true);
        await act(async () => { reject(); });
        expect(fields()).toHaveLength(0);
        expect(select).not.toHaveBeenCalled();
        await click('View log');
        expect(fields()[0].value).toBe(updated);
    });
}
