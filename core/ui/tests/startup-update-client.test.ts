import { afterEach, expect, jest, mock, test } from 'bun:test';

const updateModel = { updateStatus: null as string | null, set(value: { updateStatus: string | null }) {
    this.updateStatus = value.updateStatus;
} };
mock.module('models/update-model', () => ({ UpdateModel: updateModel }));
mock.module('const/runtime-info', () => ({ RuntimeInfo: { devMode: false } }));
mock.module('comp/settings/storage-namespace', () => ({ getStorageNamespace: () => '' }));
mock.module('util/logger', () => ({ Logger: class { warn() {} } }));
const { ServiceWorkerClient } = await import('comp/browser/service-worker-client');

const originals = new Map(['navigator', 'window', 'document', 'location', '__KEEWEBX_HOSTED_APP_UPDATES__'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let cancel: (() => void) | undefined;
afterEach(() => {
    cancel?.(); cancel = undefined;
    jest.clearAllTimers(); jest.useRealTimers(); jest.restoreAllMocks();
    ServiceWorkerClient.registration = null; ServiceWorkerClient.initialized = false; ServiceWorkerClient.documentController = null;
    updateModel.updateStatus = null;
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

function fixture() {
    jest.useFakeTimers();
    class Worker extends EventTarget {
        scriptURL = 'https://keewebx.app/service-worker.js';
        state: ServiceWorkerState = 'installed';
        posts: unknown[] = [];
        postMessage(data: unknown) { this.posts.push(data); }
    }
    const old = new Worker(), waiting = new Worker();
    let allowed = true, reloads = 0, registered = 0, updates = 0;
    const registration = Object.assign(new EventTarget(), {
        scope: 'https://keewebx.app/', active: old, waiting: waiting as Worker | null, installing: null as Worker | null,
        update: async () => { updates++; }
    });
    const container = Object.assign(new EventTarget(), {
        controller: old as Worker | null, ready: Promise.resolve(registration),
        getRegistration: async () => registration,
        register: async () => { registered++; return registration; }
    });
    const window = Object.assign(new EventTarget(), { isSecureContext: true });
    Object.defineProperty(window, 'top', { value: window });
    for (const [key, value] of Object.entries({
        navigator: { serviceWorker: container }, window,
        document: Object.assign(new EventTarget(), { baseURI: 'https://keewebx.app/next.html' }),
        location: { protocol: 'https:', origin: 'https://keewebx.app', href: 'https://keewebx.app/next.html',
            reload: () => { reloads++; } },
        __KEEWEBX_HOSTED_APP_UPDATES__: true
    })) Object.defineProperty(globalThis, key, { configurable: true, value });
    ServiceWorkerClient.registration = registration as unknown as ServiceWorkerRegistration;
    const activate = () => {
        registration.active = waiting; registration.waiting = null;
        waiting.state = 'activated'; container.controller = waiting;
        waiting.dispatchEvent(new Event('statechange')); container.dispatchEvent(new Event('controllerchange'));
    };
    const apply = () => { cancel = ServiceWorkerClient.applyUpdate(() => allowed); };
    return { Worker, old, waiting, registration, container, window, activate, apply,
        deny: () => { allowed = false; }, reloads: () => reloads, registered: () => registered, updates: () => updates };
}
async function settle() { for (let n = 0; n < 20; n++) await Promise.resolve(); }

test('manual consent activates the requested worker and reloads only once', () => {
    const f = fixture(); f.apply(); f.apply();
    expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]);
    f.activate(); f.activate(); expect(f.reloads()).toBe(1);
});

test('Classic no-argument calls can still apply a waiting web update', () => {
    const f = fixture(); cancel = ServiceWorkerClient.applyUpdate();
    expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]);
    f.activate(); expect(f.reloads()).toBe(1);
});

test('direct updater calls in local HTML never touch service-worker APIs or reload', () => {
    const f = fixture();
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('file:///vault/index.html') });
    Object.defineProperty(navigator, 'serviceWorker', { get: () => { throw new Error('Local HTML accessed service workers'); } });
    ServiceWorkerClient.init(); ServiceWorkerClient.updateReady(); cancel = ServiceWorkerClient.applyUpdate();
    expect(ServiceWorkerClient.initialized).toBe(false); expect(updateModel.updateStatus).toBeNull();
    expect(f.waiting.posts).toEqual([]); expect(f.reloads()).toBe(0);
});

test('offline registration ignores a base outside the current deployment', async () => {
    const f = fixture();
    ServiceWorkerClient.registration = null;
    for (const baseURI of ['https://other.test/', 'https://keewebx.app/sibling/']) {
        Object.assign(document, { baseURI });
        ServiceWorkerClient.init(); await settle();
        expect(ServiceWorkerClient.initialized).toBe(false);
        expect(f.registered()).toBe(0);
        expect(f.old.posts).toEqual([]);
    }
});

test('self-hosting observes a waiting shell without hosted permissions or background polling', async () => {
    const f = fixture();
    Object.defineProperty(globalThis, '__KEEWEBX_HOSTED_APP_UPDATES__', { configurable: true, value: false });
    f.registration.waiting = null;
    ServiceWorkerClient.registration = null;
    ServiceWorkerClient.init(); await settle();
    expect(f.registered()).toBe(0);
    expect(f.old.posts).toHaveLength(1);
    const { isHostedApp, canUseAppUpdates, canRefreshAppShell } = await import('comp/browser/app-update-policy');
    expect(isHostedApp()).toBe(false);
    expect(canUseAppUpdates()).toBe(false);
    expect(canRefreshAppShell()).toBe(true);
    jest.advanceTimersByTime(7200000);
    document.dispatchEvent(new Event('visibilitychange'));
    f.window.dispatchEvent(new Event('online'));
    expect(f.updates()).toBe(0); expect(f.waiting.posts).toEqual([]);
    expect(updateModel.updateStatus).toBeNull();
    f.registration.installing = f.waiting;
    f.registration.dispatchEvent(new Event('updatefound'));
    f.registration.installing = null;
    f.registration.waiting = f.waiting;
    f.waiting.dispatchEvent(new Event('statechange'));
    expect(updateModel.updateStatus).toBe('ready');
    expect(f.reloads()).toBe(0);
    f.apply();
    expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]);
    f.deny();
    f.activate();
    expect(f.reloads()).toBe(0);
});

test('foreground, restored page and hourly checks share a budget and never activate a waiting worker', async () => {
    const f = fixture();
    f.registration.waiting = null;
    ServiceWorkerClient.init(); await settle();
    const resume = () => {
        for (const name of ['pageshow', 'focus', 'online']) f.window.dispatchEvent(new Event(name));
        for (const name of ['resume', 'visibilitychange']) document.dispatchEvent(new Event(name));
    };
    resume();
    expect(f.updates()).toBe(0);
    jest.advanceTimersByTime(15 * 60_000);
    resume(); await settle();
    expect(f.updates()).toBe(1);
    jest.advanceTimersByTime(45 * 60_000); await settle();
    expect(f.updates()).toBe(2);
    f.registration.waiting = f.waiting;
    jest.advanceTimersByTime(60 * 60_000);
    resume(); await settle();
    expect(updateModel.updateStatus).toBe('ready');
    expect(f.updates()).toBe(2);
    expect(f.waiting.posts).toEqual([]);
    expect(f.reloads()).toBe(0);
});

test('background or offline sessions defer checks until visible and online', async () => {
    const f = fixture();
    f.registration.waiting = null;
    Object.assign(document, { hidden: true });
    ServiceWorkerClient.init(); await settle();
    jest.advanceTimersByTime(60 * 60_000);
    f.window.dispatchEvent(new Event('online'));
    Object.assign(document, { hidden: false });
    Object.assign(navigator, { onLine: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(f.updates()).toBe(0);
    Object.assign(navigator, { onLine: true });
    f.window.dispatchEvent(new Event('online'));
    expect(f.updates()).toBe(1);
});

test('an actual offline transition allows one immediate check on reconnect', async () => {
    const f = fixture();
    f.registration.waiting = null;
    ServiceWorkerClient.init(); await settle();
    f.window.dispatchEvent(new Event('offline'));
    f.window.dispatchEvent(new Event('online')); await settle();
    f.window.dispatchEvent(new Event('online'));
    f.window.dispatchEvent(new Event('focus'));
    expect(f.updates()).toBe(1);
    expect(f.reloads()).toBe(0);
});

test('late activation preserves a guarded reload option without interrupting a vault', async () => {
    const f = fixture();
    ServiceWorkerClient.init(f.old as unknown as ServiceWorker); await settle();
    f.activate();
    expect(updateModel.updateStatus).toBe('ready');
    expect(f.reloads()).toBe(0);
    cancel = ServiceWorkerClient.applyUpdate(() => false);
    expect(f.reloads()).toBe(0);
    f.apply();
    expect(f.reloads()).toBe(1);
    expect(f.waiting.posts).toEqual([]);
});

test('a stalled check, a failed network and a pending install cannot cause a retry storm', async () => {
    const f = fixture();
    f.registration.waiting = null;
    let fail!: () => void;
    let checks = 0;
    f.registration.update = () => {
        checks++;
        return new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); });
    };
    ServiceWorkerClient.init(); await settle();
    jest.advanceTimersByTime(60 * 60_000);
    jest.advanceTimersByTime(60 * 60_000);
    f.window.dispatchEvent(new Event('focus'));
    expect(checks).toBe(1);
    fail(); await settle();
    f.registration.installing = f.waiting;
    f.window.dispatchEvent(new Event('focus'));
    expect(checks).toBe(1);
    f.registration.installing = null;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checks).toBe(2);
    fail(); await settle();
    f.window.dispatchEvent(new Event('online'));
    expect(checks).toBe(2);
    expect(f.reloads()).toBe(0);
});

test('a new interaction or backgrounding cancels pending manual reload consent', () => {
    for (const name of ['pointerdown', 'keydown', 'drop', 'visibilitychange']) {
        const f = fixture(); f.apply();
        (name === 'visibilitychange' ? document : f.window).dispatchEvent(new Event(name));
        f.activate(); expect(f.reloads()).toBe(0);
    }
    const f = fixture();
    Object.assign(document, { hidden: true });
    f.apply();
    expect(f.waiting.posts).toEqual([]);
});

test('an active vault cannot request an update or reload after activation', () => {
    const unsafe = fixture(); unsafe.deny(); unsafe.apply();
    expect(unsafe.waiting.posts).toEqual([]); unsafe.activate(); expect(unsafe.reloads()).toBe(0);
    const racing = fixture(); racing.apply(); racing.deny(); racing.activate(); expect(racing.reloads()).toBe(0);
});

test('an expired activation leaves no delayed reload even after a later lock', () => {
    const f = fixture(); f.apply(); jest.advanceTimersByTime(2500);
    f.activate(); expect(f.reloads()).toBe(0);
});

test('the deadline is enforced even when the timeout callback is queued', () => {
    const f = fixture(); let now = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    f.apply(); now += 2500; f.activate(); expect(f.reloads()).toBe(0);
});

test('unmount, unlock cancellation and page exit remove activation listeners', () => {
    for (const reason of ['cancel', 'pagehide']) {
        const f = fixture(); f.apply();
        if (reason === 'cancel') cancel!(); else f.window.dispatchEvent(new Event('pagehide'));
        f.activate(); expect(f.reloads()).toBe(0);
    }
});

test('an unrelated controller change cannot consume consent for the requested worker', () => {
    const f = fixture(); f.apply();
    f.container.controller = new f.Worker(); f.container.dispatchEvent(new Event('controllerchange'));
    expect(f.reloads()).toBe(0); f.activate(); expect(f.reloads()).toBe(1);
});

test('missing, foreign and failed waiting workers do not reload', () => {
    for (const reason of ['missing', 'script', 'scope', 'post', 'redundant']) {
        const f = fixture();
        if (reason === 'missing') f.registration.waiting = null;
        if (reason === 'script') f.waiting.scriptURL = 'https://keewebx.app/another.js';
        if (reason === 'scope') f.registration.scope = 'https://keewebx.app/another/';
        if (reason === 'post') f.waiting.postMessage = () => { throw new Error('Worker terminated'); };
        f.apply();
        if (reason === 'redundant') { f.waiting.state = 'redundant'; f.waiting.dispatchEvent(new Event('statechange')); }
        f.activate(); expect(f.reloads()).toBe(0);
    }
});

test('only a waiting app update is ready; initial caching and activated updates are silent', () => {
    const f = fixture(); ServiceWorkerClient.updateReady(); expect(updateModel.updateStatus).toBe('ready');
    f.container.controller = null; ServiceWorkerClient.updateReady(); expect(updateModel.updateStatus).toBeNull();
    f.activate(); ServiceWorkerClient.updateReady(); expect(updateModel.updateStatus).toBeNull();
});

test('init reuses the startup registration and observes an already installing update', async () => {
    const f = fixture(); f.registration.waiting = null; f.registration.installing = f.waiting;
    f.waiting.state = 'installing'; ServiceWorkerClient.init(); await settle();
    expect(f.registered()).toBe(0); expect(updateModel.updateStatus).toBeNull();
    f.registration.installing = null; f.registration.waiting = f.waiting;
    f.waiting.state = 'installed'; f.waiting.dispatchEvent(new Event('statechange'));
    expect(updateModel.updateStatus).toBe('ready'); f.activate(); expect(updateModel.updateStatus).toBeNull();
    expect(f.reloads()).toBe(0);
});

test('manual checks bypass the foreground cooldown, coalesce and never apply a worker', async () => {
    const f = fixture();
    f.registration.waiting = null;
    ServiceWorkerClient.init(); await settle();
    const check = () => ServiceWorkerClient.checkForUpdates();
    expect(await Promise.all([check(), check()])).toEqual(['checked', 'checked']);
    expect(f.updates()).toBe(1);
    f.registration.waiting = f.waiting;
    expect(await check()).toBe('ready');
    expect(updateModel.updateStatus).toBe('ready');
    expect(f.updates()).toBe(1);
    expect(f.waiting.posts).toEqual([]);
    expect(f.reloads()).toBe(0);
});

test('manual checks fail safely on unavailable, offline, unrelated and non-hosted registrations', async () => {
    const f = fixture();
    f.registration.waiting = null;
    const check = () => ServiceWorkerClient.checkForUpdates();
    Object.assign(navigator, { onLine: false });
    expect(await check()).toBe('failed');
    Object.assign(navigator, { onLine: true });
    f.registration.scope += 'other/';
    expect(await check()).toBe('failed');
    f.registration.scope = 'https://keewebx.app/';
    Object.defineProperty(globalThis, '__KEEWEBX_HOSTED_APP_UPDATES__', { configurable: true, value: false });
    expect(await check()).toBe('failed');
    Object.defineProperty(globalThis, '__KEEWEBX_HOSTED_APP_UPDATES__', { configurable: true, value: true });
    ServiceWorkerClient.registration = null;
    expect(await check()).toBe('failed');
    expect(f.updates()).toBe(0);
    expect(f.reloads()).toBe(0);
});

test('a failed or stalled manual check returns control without claiming an update', async () => {
    const f = fixture();
    f.registration.waiting = null;
    f.registration.update = async () => { throw new Error('network error'); };
    expect(await ServiceWorkerClient.checkForUpdates()).toBe('failed');
    f.registration.update = () => new Promise<void>(() => {});
    const check = ServiceWorkerClient.checkForUpdates();
    jest.advanceTimersByTime(15_000);
    expect(await check).toBe('failed');
    f.registration.update = async () => {};
    expect(await ServiceWorkerClient.checkForUpdates()).toBe('checked');
    expect(updateModel.updateStatus).toBeNull();
    expect(f.reloads()).toBe(0);
});

test('a hosted PWA without service workers can show the version and a failed manual check', async () => {
    const f = fixture();
    const { isHostedApp } = await import('comp/browser/app-update-policy');
    Reflect.deleteProperty(navigator, 'serviceWorker');
    expect(isHostedApp()).toBe(true);
    expect(await ServiceWorkerClient.checkForUpdates()).toBe('failed');
    expect(f.updates()).toBe(0);
    expect(f.reloads()).toBe(0);
});

test('an installing shell must finish before a manual check reports success', async () => {
    const f = fixture();
    f.registration.waiting = null;
    f.registration.installing = f.waiting;
    f.waiting.state = 'installing';
    const first = ServiceWorkerClient.checkForUpdates();
    await settle();
    f.waiting.state = 'redundant';
    f.waiting.dispatchEvent(new Event('statechange'));
    expect(await first).toBe('failed');
    const next = f.registration.installing = new f.Worker();
    next.state = 'installing';
    const retry = ServiceWorkerClient.checkForUpdates();
    await settle();
    f.registration.installing = null;
    f.registration.waiting = next;
    next.state = 'installed';
    next.dispatchEvent(new Event('statechange'));
    expect(await retry).toBe('ready');
    expect(next.posts).toEqual([]);
    expect(f.reloads()).toBe(0);
});
