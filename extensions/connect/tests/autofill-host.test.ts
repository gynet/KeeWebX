import { expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { XmlUtils } from 'kdbxweb';
import type { Surface } from '../app/mesh/autofill';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';

mock.module('app/i18n', () => ({ t: (text: string) => text }));
mock.module('../app/mesh/vault-permissions', () => ({ browser() {}, Permissions() {} }));
mock.module('../app/mesh/browser-row', () => ({ BrowserRow() {} }));
const { useAutofillHost } = await import('../app/mesh/autofill');

test.each(['focus', 'pageshow', 'visibilitychange'])('%s reopens an unavailable host only once and only when visible', async event => {
    const originals = ['window', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    const page = Object.assign(new EventTarget(), { hidden: false });
    const root = XmlUtils.parse('<root/>').documentElement;
    Object.assign(globalThis, { window: new EventTarget(), document: page });
    const target = event === 'visibilitychange' ? page : window;
    const open = mock(async (_model: Surface['model'], signal: AbortSignal) =>
        ({ signal }) as Awaited<ReturnType<Surface['open']>>);
    open.mockRejectedValueOnce(Error('Storage unavailable')).mockRejectedValueOnce(Error('Still unavailable'));
    const mesh = { status: 'ready' as const, signal: new AbortController().signal };
    const model = {} as Surface['model'];
    let state!: ReturnType<typeof useAutofillHost>;
    function Listener() {
        state = useAutofillHost({ model, mesh, open });
        return null;
    }
    using clock = deadlineClock();
    try {
        await act(() => render(h(Listener, {}), root));
        await act(async () => { clock.advance(1200); });
        expect(state.unavailable).toBe(true);
        page.hidden = true;
        await act(async () => { target.dispatchEvent(new Event(event)); });
        expect(open).toHaveBeenCalledTimes(2);
        page.hidden = false;
        await act(() => {
            target.dispatchEvent(new Event(event));
            target.dispatchEvent(new Event(event));
        });
        await act(() => Promise.resolve()); // Flush the read started by the new effect.
        expect(state.unavailable).toBe(false);
        const restored = state.host!;
        expect(restored.signal.aborted).toBe(false);
        await act(() => { target.dispatchEvent(new Event(event)); });
        expect(state.host).toBe(restored);
        expect(open).toHaveBeenCalledTimes(3);
    } finally {
        await act(() => render(null, root));
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});
