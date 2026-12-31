import { afterEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { XmlUtils } from 'kdbxweb';

mock.module('app/i18n', () => ({ t: (text: string) => text }));
const { BrowserInvitation } = await import('../app/mesh/scan');

const originals = ['window', 'document'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
let root: Element;
afterEach(async () => {
    await act(() => render(null, root));
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

function container() {
    const doc = XmlUtils.parse('<root/>');
    const create = doc.createElementNS.bind(doc);
    doc.createElementNS = (ns, tag) => {
        const node = create(ns, tag);
        return Object.assign(node, {
            draggable: true, style: {}, remove() { node.parentNode?.removeChild(node); }
        });
    };
    root = doc.documentElement;
    Object.assign(globalThis, { window: new EventTarget(), document: doc });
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
});
