import { expect, mock, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

const source = await Bun.file(new URL('../bridge/worker.js', import.meta.url)).text();
const origin = 'https://vault.example.test';
const sender = 'a7'.repeat(32);
const wake = 'connect-port/wake/' + sender + '/';

class WindowClient {
    readonly focus = mock(async () => {});
    readonly postMessage = mock(() => {});
    constructor(readonly url: string, readonly frameType = 'top-level') {}
}

function worker(scope = wake, base = origin + '/') {
    const listeners = new Map<string, (event: unknown) => void>();
    const showNotification = mock(async (_title: string, _options: NotificationOptions) => {});
    const windows: WindowClient[] = [];
    const openWindow = mock(async (_url: string) => {});
    const matchAll = mock(async (_options: { type: string; includeUncontrolled: boolean }) => windows);
    const self = {
        location: new URL('connect-port/worker.js', base),
        registration: { scope: new URL(scope, base).href, showNotification },
        clients: { matchAll, openWindow },
        addEventListener(type: string, handle: (event: unknown) => void) { listeners.set(type, handle); }
    };
    runInNewContext(source, { self, WindowClient, URL, TextEncoder });
    async function dispatch(type: string, event: object) {
        const pending: Promise<unknown>[] = [];
        const handler = listeners.get(type);
        if (!handler) throw Error('No listener for ' + type);
        handler(Object.assign(event, { waitUntil(task: Promise<unknown>) { pending.push(task); } }));
        expect(pending).toHaveLength(1);
        await Promise.all(pending);
    }
    const close = mock(() => {});
    const click = () => dispatch('notificationclick', {
        notification: { close, data: { url: 'https://other.example.test/', action: 'fill' } }
    });
    return { listeners, windows, showNotification, openWindow, matchAll, close, click, dispatch };
}

test('ordinary bridge and lookalike scopes never handle push or notification clicks', () => {
    for (const scope of ['connect-port/', 'connect-port/wake/', wake + 'extra/', wake.slice(0, -1),
        wake.replace(sender, sender.slice(1)), wake.replace(sender, sender.toUpperCase()), 'other/' + wake,
        wake + '?unexpected', 'https://other.example.test/' + wake]) {
        const { listeners } = worker(scope);
        expect(listeners.has('message')).toBe(true);
        expect(listeners.has('push')).toBe(false);
        expect(listeners.has('notificationclick')).toBe(false);
    }
});

test('empty and untrusted push payloads produce the same fixed reminder without reading payload data', async () => {
    const { dispatch, showNotification, openWindow, matchAll } = worker();
    await dispatch('push', { data: null });
    const read = mock(() => ({ title: 'Account', body: 'Sensitive detail', url: 'https://other.example.test/' }));
    await dispatch('push', { data: { json: read, text: read, arrayBuffer: read } });
    expect(read).not.toHaveBeenCalled();
    const template = ['KeeWebX', { body: 'Open KeeWebX to review a request.', tag: 'kwx-review' }];
    expect(showNotification.mock.calls).toEqual([template, template]);
    expect(openWindow).not.toHaveBeenCalled();
    expect(matchAll).toHaveBeenCalledTimes(2);
});

test('push offers only a local hint to one existing outer app, without focus or navigation', async () => {
    const { dispatch, windows, openWindow, showNotification, matchAll } = worker();
    const other = [new WindowClient(origin + '/app?extra'), new WindowClient(origin + '/app', 'nested'),
        new WindowClient('https://other.example.test/app'), new WindowClient(origin + '/connect/fill.html')];
    const app = new WindowClient(origin + '/index.html');
    windows.push(...other, app, new WindowClient(origin + '/app'));
    await dispatch('push', { data: { url: 'https://private.invalid', action: 'fill' } });
    expect(app.postMessage.mock.calls).toEqual([[{ kind: 'keewebx-connect-wake-v1', at: expect.any(Number) }]]);
    for (const client of windows) {
        expect(client.focus).not.toHaveBeenCalled();
        if (client !== app) expect(client.postMessage).not.toHaveBeenCalled();
    }
    matchAll.mockRejectedValueOnce(Error('App suspended'));
    await dispatch('push', { data: null });
    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(openWindow).not.toHaveBeenCalled();
});

test('click focuses only an existing outer app window without forwarding action or payload', async () => {
    for (const frame of ['top-level', 'auxiliary']) {
        const { windows, close, click, matchAll, openWindow } = worker();
        const app = new WindowClient(origin + '/app', frame);
        const rejected = [new WindowClient('https://other.example.test/app'),
            new WindowClient(origin + '/app', 'nested'), new WindowClient(origin + '/app?site=unexpected')];
        windows.push(...rejected, app);
        await click();
        expect(close).toHaveBeenCalledTimes(1);
        expect(matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true });
        expect(app.focus).toHaveBeenCalledTimes(1);
        expect(app.postMessage).not.toHaveBeenCalled();
        for (const client of rejected) expect(client.focus).not.toHaveBeenCalled();
        expect(openWindow).not.toHaveBeenCalled();
    }
});

test('click reuses the installed app at an exact entry URL in this deployment', async () => {
    for (const base of [origin + '/', origin + '/vaults/private/']) {
        for (const path of ['app/', 'index.html', 'next.html']) {
            const { windows, click, openWindow } = worker(wake, base);
            const app = new WindowClient(base + path);
            windows.push(app);
            await click();
            expect(app.focus).toHaveBeenCalledTimes(1);
            expect(app.postMessage).not.toHaveBeenCalled();
            expect(openWindow).not.toHaveBeenCalled();
        }
    }
});

test('click opens the canonical app if the matching window closes before focus', async () => {
    const base = origin + '/vaults/private/';
    const { windows, click, openWindow } = worker(wake, base);
    const app = new WindowClient(base + 'next.html');
    app.focus.mockRejectedValueOnce(new Error('Window closed'));
    windows.push(app);
    await click();
    expect(app.focus).toHaveBeenCalledTimes(1);
    expect(app.postMessage).not.toHaveBeenCalled();
    expect(openWindow.mock.calls).toEqual([[base + 'app']]);
});

test('click opens only the app at the worker deployment root when no safe window exists', async () => {
    for (const base of [origin + '/', origin + '/vaults/private/']) {
        const { windows, close, click, openWindow } = worker(wake, base);
        windows.push(new WindowClient(base + 'app#unexpected'), new WindowClient(base + 'connect-port/relay.html'),
            new WindowClient('https://other.example.test/app'), new WindowClient(base + 'app', 'nested'));
        windows.push(new WindowClient(base + 'next.html#unexpected'), new WindowClient(base + 'index.html?site=unexpected'),
            new WindowClient(base + 'next.html', 'nested'), new WindowClient('https://other.example.test/index.html'));
        if (base !== origin + '/') windows.push(new WindowClient(origin + '/app'), new WindowClient(origin + '/index.html'));
        await click();
        expect(close).toHaveBeenCalledTimes(1);
        expect(openWindow.mock.calls).toEqual([[base + 'app']]);
        for (const client of windows) expect(client.focus).not.toHaveBeenCalled();
    }
});
