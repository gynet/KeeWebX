import { afterEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { XmlUtils } from 'kdbxweb';

const open = mock((_video: HTMLVideoElement, _signal: AbortSignal, _accept: (code: string) => boolean) =>
    new Promise<string>(() => {}));
mock.module('@keewebx/p2p/camera', () => ({ readCamera: open }));
mock.module('app/i18n', () => ({ t: (text: string) => text }));
const { BrowserInvitation, ScanConnect } = await import('../app/mesh/scan');

const originals = ['window', 'document'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
let root: Element;
afterEach(async () => {
    await act(() => render(null, root));
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
    open.mockClear();
});

function container() {
    const doc = XmlUtils.parse('<root/>');
    const create = doc.createElementNS.bind(doc);
    doc.createElementNS = (ns, tag) => {
        const events = new Map<string, EventListener>();
        const node = create(ns, tag);
        if (tag === 'img') Object.assign(node, { draggable: true });
        return Object.assign(node, {
            remove() { node.parentNode?.removeChild(node); },
            style: {}, scrollIntoView() {},
            addEventListener: (name: string, listener: EventListener) => events.set(name, listener),
            removeEventListener: (name: string) => events.delete(name),
            dispatchEvent(event: Event) {
                events.get(event.type)?.call(node, event);
                return !event.defaultPrevented;
            }
        });
    };
    root = doc.documentElement;
    const document = Object.assign(new EventTarget(), { hidden: false });
    Object.assign(globalThis, { window: new EventTarget(), document });
    return document;
}

async function mount() {
    // Resolve the camera even after cancellation to test late results.
    const document = container();
    const camera = Promise.withResolvers<string>();
    open.mockReturnValueOnce(camera.promise);
    const session = new AbortController();
    const onCancel = mock(() => {});
    const onScan = mock((_text: string) => {});
    const props = { onCancel, onScan, signal: session.signal, valid: (text: string) => text === 'match' };
    await act(() => render(h(ScanConnect, props), root));
    const [, signal, accept] = open.mock.calls[0];
    return { signal, accept, session, document, camera, onCancel, onScan };
}

test('a browser invitation displays a local, non-draggable QR only while the invitation is present', async () => {
    container();
    const show = (text: string) => act(() => render(h(BrowserInvitation, { text }), root));
    const image = () => root.getElementsByTagName('img')[0];
    await show('synthetic invitation');
    const src = image().getAttribute('src');
    expect(src).toStartWith('data:image/gif;base64,');
    expect(image().getAttribute('alt')).toBe('Invitation');
    expect((image() as HTMLImageElement).draggable).toBe(false);
    expect((image() as HTMLImageElement).style.maxWidth).toBe('18rem');
    await show('replacement invitation');
    expect(image().getAttribute('src')).not.toBe(src);
    await show('');
    expect(image()).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
});

test('an unrelated QR gives feedback without disclosing it or reopening the camera', async () => {
    const c = await mount();
    expect(root.textContent).toContain('Point the camera at the Connect QR code on the other device.');
    await act(() => { expect(c.accept('untrusted-content')).toBe(false); });
    // Preact updates Text.data directly. The XML DOM does not mirror it into nodeValue.
    const status = root.getElementsByTagName('p')[0].firstChild as Text;
    expect(status.data).toContain('invalid or expired');
    expect(status.data).not.toContain('untrusted-content');
    expect(open).toHaveBeenCalledTimes(1);
    expect(c.accept('match')).toBe(true);
    await act(async () => c.camera.resolve('match'));
    expect(c.onScan).toHaveBeenCalledWith('match');
    expect(c.signal.aborted).toBe(true);
    expect(c.onCancel).not.toHaveBeenCalled();
});

for (const action of ['hidden', 'pagehide', 'abort', 'cancel', 'unmount']) {
    test(action + ' stops scanning and suppresses a late result', async () => {
        const c = await mount();
        await act(() => {
            if (action === 'hidden') {
                c.document.hidden = true;
                c.document.dispatchEvent(new Event('visibilitychange'));
            }
            if (action === 'pagehide') window.dispatchEvent(new Event('pagehide'));
            if (action === 'abort') c.session.abort();
            if (action === 'cancel') root.getElementsByTagName('button')[0].dispatchEvent(new Event('click'));
            if (action === 'unmount') render(null, root);
        });
        expect(c.signal.aborted).toBe(true);
        await act(async () => c.camera.resolve('match'));
        expect(c.onScan).not.toHaveBeenCalled();
        expect(c.onCancel).toHaveBeenCalledTimes(action === 'unmount' ? 0 : 1);
    });
}
