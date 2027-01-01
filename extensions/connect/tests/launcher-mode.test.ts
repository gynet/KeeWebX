import { expect, test } from 'bun:test';
import { stillSelected, type SiteGate } from '../client/userscript/mesh/site-gate';

test('the captured mode fails closed on storage errors and cannot revive after switching back', async () => {
    expect(await stillSelected()).toBe(true); // standalone preview
    const stop = new AbortController();
    const { signal } = stop;
    expect(await stillSelected({ signal, async current() { throw Error('storage denied'); } })).toBe(false);
    expect(await stillSelected({ signal, current: async () => false })).toBe(false);
    const read = Promise.withResolvers<boolean>();
    const pending = stillSelected({ signal, current: () => read.promise });
    stop.abort();
    read.resolve(true);
    expect(await pending).toBe(false);
    expect(await stillSelected({ signal, current: async () => true })).toBe(false);
});

async function inPicker(run: (ctx: {
    stop: AbortController;
    gate: SiteGate;
    attach: (unified: boolean) => void;
    forwarded: string[];
    closed: () => boolean;
}) => Promise<void>) {
    const stop = new AbortController();
    const gate = { signal: stop.signal, current: async () => true };
    const host = 'https://client.keewebx.test', origin = 'https://login.example.test';
    const id = crypto.randomUUID(), proof = crypto.randomUUID(), until = Date.now() + 60_000;
    const data = new TextEncoder().encode(JSON.stringify([id, proof, origin, until]));
    const digest = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', data))));
    const forwarded: string[] = [];
    let closed = false;
    const opener = { closed: false, postMessage() {} };
    let deliver: ((event: unknown) => void) | undefined;
    const window = { opener, close() { closed = true; },
        addEventListener(type: string, handler: (event: unknown) => void) {
            if (type === 'message') deliver = handler;
        },
        postMessage(value: { origin: string }) { forwarded.push(value.origin); } };
    const globals = {
        __FILL_HOST__: host, __LOGIN_ORIGINS__: [], window, top: window, isSecureContext: true,
        location: new URL(host + '/connect/fill.html'),
        document: Object.assign(new EventTarget(), { readyState: 'complete', hidden: false }),
        GM_info: { injectInto: 'content' },
        GM: { async getValue(name: string) { if (name === 'kwx-site-' + id) return { digest, until }; },
            async setValue() {}, async deleteValue() {} }
    };
    const before = Object.getOwnPropertyDescriptors(globalThis);
    const port = new MessageChannel();
    try {
        for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
        const { install } = await import('../client/userscript/mesh/sites');
        install(undefined, gate);
        const attach = (unified: boolean) => {
            const data = { id, proof, kind: 'keewebx/site/1/attach' + (unified ? '/unified' : '') };
            deliver!({ isTrusted: true, source: opener, data, origin, ports: [port.port1] });
        };
        await run({ stop, gate, attach, forwarded, closed: () => closed });
    } finally {
        stop.abort();
        port.port1.close();
        port.port2.close();
        for (const key of Object.keys(globals)) {
            if (before[key]) Object.defineProperty(globalThis, key, before[key]);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
}

test('the unified picker ignores the preview channel and closes an authenticated picker on mode change', () =>
    inPicker(async ({ stop, gate, attach, forwarded, closed }) => {
        const checked = Promise.withResolvers<void>();
        gate.current = async () => { checked.resolve(); return true; };
        attach(false);
        await Bun.sleep(5);
        expect(forwarded).toEqual([]);
        attach(true);
        await checked.promise;
        await Bun.sleep(0);
        expect(forwarded).toEqual(['https://login.example.test']);
        expect(closed()).toBe(false);
        stop.abort();
        expect(closed()).toBe(true);
    }));

test('even a valid ticket cannot disclose the origin if the mode changes during verification', () =>
    inPicker(async ({ stop, gate, attach, forwarded }) => {
        const checking = Promise.withResolvers<void>(), read = Promise.withResolvers<boolean>();
        gate.current = async () => { checking.resolve(); return read.promise; };
        attach(true);
        await checking.promise;
        stop.abort();
        read.resolve(true);
        await Bun.sleep(0);
        expect(forwarded).toEqual([]);
    }));

test('a stale Mesh reminder cannot send a push after the browser switches to Web Tab', () =>
    inPicker(async ({ stop, gate }) => {
        const { reminderPort } = await import('../client/userscript/mesh/reminder-port');
        const checking = Promise.withResolvers<void>(), read = Promise.withResolvers<boolean>();
        gate.current = async () => { checking.resolve(); return read.promise; };
        const fetch = globalThis.fetch;
        let requests = 0;
        const port = reminderPort(Date.now() + 60_000, gate);
        try {
            globalThis.fetch = (async () => { requests++; throw Error('Unexpected delivery'); }) as unknown as typeof fetch;
            port.postMessage({ url: 'https://web.push.apple.com/fixture_offline_only',
                authorization: 'vapid t=a.b.' + 'x'.repeat(86) + ', k=' + 'y'.repeat(87) });
            await checking.promise;
            stop.abort();
            read.resolve(true);
            await Bun.sleep(0);
            expect(requests).toBe(0);
        } finally {
            globalThis.fetch = fetch;
            port.close();
        }
    }));
