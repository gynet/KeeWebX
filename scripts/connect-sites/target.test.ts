import { expect, test } from 'bun:test';

test('searches in one picker share one reminder attempt, including a failed delivery', async () => {
    const host = 'https://client.keewebx.test';
    const globals = {
        __FILL_HOST__: host, window: { opener: { closed: false } },
        location: { href: host + '/connect/fill.html' }, document: { hidden: false }
    };
    const before = Object.getOwnPropertyDescriptors(globalThis);
    const form = new MessageChannel();
    const wake = new MessageChannel();
    const stop = new AbortController();
    try {
        for (const [key, value] of Object.entries(globals)) {
            Object.defineProperty(globalThis, key, { configurable: true, value });
        }
        const { Site } = await import('./target');
        const site = new Site('https://login.keewebx.test', Date.now() + 60_000, form.port1, stop, wake.port1);
        const send = site.transport!;
        const stale = site.transport!;
        const url = 'https://push.example.test';
        await expect(send(url, { signal: AbortSignal.abort() })).rejects.toThrow('Expired');
        expect(site.reminderAttempted).toBe(false);
        wake.port2.onmessage = () => wake.port2.postMessage(0);
        const pending = send(url, { signal: stop.signal });
        expect(site.reminderAttempted).toBe(true);
        expect(site.transport).toBeUndefined();
        await expect(stale(url, { signal: stop.signal })).rejects.toThrow('Unavailable');
        await expect(pending).rejects.toThrow('Unavailable');
        expect(site.transport).toBeUndefined();
        expect(site.current()).toBe(true);
    } finally {
        stop.abort();
        for (const channel of [form, wake]) { channel.port1.close(); channel.port2.close(); }
        for (const key of Object.keys(globals)) {
            if (before[key]) Object.defineProperty(globalThis, key, before[key]);
            else Reflect.deleteProperty(globalThis, key);
        }
    }
});
