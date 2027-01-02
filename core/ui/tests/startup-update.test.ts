import { afterEach, expect, jest, mock, test } from 'bun:test';

mock.module('const/runtime-info', () => ({ RuntimeInfo: { devMode: false } }));
const { checkStartupUpdate, startupUpdateBudget } = await import('../src/startup-update');

const globals = new Map(['navigator', 'window', 'document', 'location', '__KW_STORAGE_NAMESPACE__', '__KEEWEBX_HOSTED_APP_UPDATES__']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
afterEach(() => {
    jest.useRealTimers(); jest.restoreAllMocks();
    for (const [key, descriptor] of globals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});
async function settle() { for (let n = 0; n < 20; n++) await Promise.resolve(); }

function fixture(base = 'https://keewebx.app/', hosted = true) {
    const workerURL = new URL('service-worker.js', base).href;
    class Worker extends EventTarget {
        scriptURL = workerURL;
        state: ServiceWorkerState = 'installed';
        posts: unknown[] = [];
        postMessage(data: unknown) { this.posts.push(data); }
    }
    const old = new Worker(), waiting = new Worker();
    let reloads = 0, updates = 0, registrations = 0, allowed = true;
    const registration = Object.assign(new EventTarget(), { scope: new URL('.', base).href,
        active: old as Worker | null, waiting: null as Worker | null, installing: null as Worker | null,
        update: async () => { updates++; } });
    const container = Object.assign(new EventTarget(), { controller: old as Worker | null,
        getRegistration: async (_url: string) => registration as unknown as ServiceWorkerRegistration | undefined,
        register: async (url: string, options: RegistrationOptions) => {
            registrations++; expect(url).toBe(workerURL); expect(options.updateViaCache).toBe('none');
            return registration as unknown as ServiceWorkerRegistration;
        } });
    const window = { isSecureContext: true, get top() { return window; } };
    Object.defineProperties(globalThis, {
        window: { configurable: true, value: window },
        document: { configurable: true, value: { baseURI: base } },
        location: { configurable: true, value: new URL(base) },
        navigator: { configurable: true, value: { serviceWorker: container } },
        __KEEWEBX_HOSTED_APP_UPDATES__: { configurable: true, value: hosted }
    });
    const options = { container: container as unknown as ServiceWorkerContainer, scriptURL: workerURL,
        reload: () => { reloads++; }, canReload: () => allowed, timeoutMs: 2500 };
    const activate = () => {
        registration.active = waiting; registration.waiting = registration.installing = null;
        waiting.state = 'activated'; container.controller = waiting;
        container.dispatchEvent(new Event('controllerchange'));
    };
    return { Worker, old, waiting, registration, container, options, activate,
        reloads: () => reloads, updates: () => updates, registrations: () => registrations,
        deny: () => { allowed = false; } };
}

test('a waiting version is activated and reloaded before a vault may start', async () => {
    const f = fixture(); f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate(f.options); await settle();
    expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]); expect(f.reloads()).toBe(0);
    f.activate(); expect(await checking).toBe('reloading'); expect(f.reloads()).toBe(1);
    f.activate(); expect(f.reloads()).toBe(1);
});

test('a secondary document promoted after activation refreshes before creating a stale vault model', async () => {
    const f = fixture();
    f.activate();
    const options = { ...f.options, documentController: f.old as unknown as ServiceWorker };
    expect(await checkStartupUpdate(options)).toBe('reloading');
    expect(f.updates()).toBe(0); expect(f.reloads()).toBe(1);
    expect(await checkStartupUpdate({ ...options, documentController: f.options.container.controller })).toBe('continue');
    expect(f.updates()).toBe(1); expect(f.reloads()).toBe(1);
});

test('every online controlled startup checks the network when no update is pending', async () => {
    const f = fixture(); expect(await checkStartupUpdate(f.options)).toBe('continue');
    expect(f.updates()).toBe(1); expect(f.reloads()).toBe(0);
});

test('offline startup skips the network check yet can activate a previously downloaded worker', async () => {
    const f = fixture();
    Object.assign(navigator, { onLine: false });
    expect(await checkStartupUpdate(f.options)).toBe('continue');
    expect(f.updates()).toBe(0);
    f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate(f.options); await settle();
    f.activate(); expect(await checking).toBe('reloading');
    expect(f.reloads()).toBe(1);
});

test('a first visit starts without waiting for its offline precache or reloading', async () => {
    const f = fixture(); f.container.controller = null; f.registration.active = null; f.registration.installing = f.waiting;
    expect(await checkStartupUpdate(f.options)).toBe('continue'); expect(f.reloads()).toBe(0); expect(f.updates()).toBe(0);
});

test('a download that finishes after the startup budget cannot reload a running vault', async () => {
    jest.useFakeTimers(); const f = fixture(); f.registration.installing = f.waiting; f.waiting.state = 'installing';
    const checking = checkStartupUpdate(f.options); await settle(); jest.advanceTimersByTime(2500);
    expect(await checking).toBe('continue'); f.registration.installing = null; f.registration.waiting = f.waiting;
    f.waiting.state = 'installed'; f.waiting.dispatchEvent(new Event('statechange')); f.activate();
    expect(f.waiting.posts).toEqual([]); expect(f.reloads()).toBe(0);
});

test('offline and hung version checks continue within the same startup budget', async () => {
    const offline = fixture(); offline.registration.update = async () => { throw new Error('Offline'); };
    expect(await checkStartupUpdate(offline.options)).toBe('continue'); expect(offline.reloads()).toBe(0);
    jest.useFakeTimers(); const hung = fixture(); hung.registration.update = () => new Promise(() => {});
    const checking = checkStartupUpdate(hung.options); await settle(); jest.advanceTimersByTime(2500);
    expect(await checking).toBe('continue'); expect(hung.reloads()).toBe(0);
});

test('slow navigation reduces the wait without skipping activation or reloading an open vault', async () => {
    expect(startupUpdateBudget(0)).toBe(2500);
    expect(startupUpdateBudget(1600)).toBe(1650);
    expect(startupUpdateBudget(60_000)).toBe(1000);
    jest.useFakeTimers();
    const f = fixture();
    f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate({ ...f.options, timeoutMs: startupUpdateBudget(1600) });
    await settle();
    expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]);
    jest.advanceTimersByTime(1650);
    expect(await checking).toBe('continue');
    f.activate();
    expect(f.reloads()).toBe(0);
});

test('abort while reading registrations prevents a late worker registration or reload', async () => {
    const f = fixture(), controller = new AbortController();
    let resolve!: (value: ServiceWorkerRegistration | undefined) => void;
    f.container.getRegistration = () => new Promise(yes => { resolve = yes; });
    const checking = checkStartupUpdate({ ...f.options, signal: controller.signal });
    controller.abort(); expect(await checking).toBe('continue'); resolve(undefined); await settle();
    expect(f.registrations()).toBe(0); expect(f.reloads()).toBe(0);
});

test('a new active vault or lost App ownership prevents reloading after activation', async () => {
    const f = fixture(); f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate(f.options); await settle(); f.deny(); f.activate();
    expect(await checking).toBe('continue'); expect(f.reloads()).toBe(0);
});

test('expiry before a queued state event cannot activate a new worker', async () => {
    jest.useFakeTimers(); const f = fixture(); f.registration.installing = f.waiting;
    let now = 1000; jest.spyOn(Date, 'now').mockImplementation(() => now);
    const checking = checkStartupUpdate(f.options); await settle(); now += 3000;
    f.registration.waiting = f.waiting; f.waiting.dispatchEvent(new Event('statechange'));
    expect(f.waiting.posts).toEqual([]); jest.advanceTimersByTime(2500); expect(await checking).toBe('continue');
});

test('an update discovered by the startup network check finishes before continuing', async () => {
    const f = fixture();
    f.registration.update = async () => {
        f.registration.installing = f.waiting; f.waiting.state = 'installing';
        f.registration.dispatchEvent(new Event('updatefound'));
    };
    let continued = false;
    const checking = checkStartupUpdate(f.options).then(result => { continued = true; return result; });
    await settle(); expect(continued).toBe(false);
    f.registration.installing = null; f.registration.waiting = f.waiting;
    f.waiting.state = 'installed'; f.waiting.dispatchEvent(new Event('statechange'));
    expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]); expect(continued).toBe(false);
    f.activate(); expect(await checking).toBe('reloading'); expect(f.reloads()).toBe(1);
});

test('an unrelated controller change does not reload before the requested worker takes control', async () => {
    const f = fixture(); f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate(f.options); await settle();
    f.container.controller = new f.Worker(); f.container.dispatchEvent(new Event('controllerchange'));
    expect(f.reloads()).toBe(0);
    f.activate(); expect(await checking).toBe('reloading'); expect(f.reloads()).toBe(1);
});

test('a requested activation that completes after timeout cannot reload', async () => {
    jest.useFakeTimers(); const f = fixture(); f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate(f.options); await settle();
    expect(f.waiting.posts).toHaveLength(1);
    jest.advanceTimersByTime(2500); expect(await checking).toBe('continue');
    f.activate(); expect(f.reloads()).toBe(0);
});

test('aborting an activation removes its reload permission', async () => {
    const f = fixture(), controller = new AbortController(); f.registration.waiting = f.waiting;
    const checking = checkStartupUpdate({ ...f.options, signal: controller.signal }); await settle();
    controller.abort(); expect(await checking).toBe('continue'); f.activate(); expect(f.reloads()).toBe(0);
});

test('an unsafe caller cannot begin or resume registration work', async () => {
    const f = fixture(); f.deny();
    expect(await checkStartupUpdate(f.options)).toBe('continue'); expect(f.updates()).toBe(0);
    const pending = fixture(); let resolve!: (value: undefined) => void;
    pending.container.getRegistration = () => new Promise(yes => { resolve = yes; });
    const checking = checkStartupUpdate(pending.options); pending.deny(); resolve(undefined);
    expect(await checking).toBe('continue'); expect(pending.registrations()).toBe(0);
});

test('a worker outside the app scope cannot be updated or activated at startup', async () => {
    const f = fixture(); f.registration.scope = 'https://keewebx.app/other/';
    f.container.register = async (_url, options) => {
        expect(options.scope).toBe('https://keewebx.app/');
        throw new Error('App registration unavailable');
    };
    expect(await checkStartupUpdate(f.options)).toBe('continue'); expect(f.updates()).toBe(0);
    expect(f.waiting.posts).toEqual([]);
});

test('direct startup checks in local HTML never access service workers', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'file:' } });
    try {
        const options = { get container(): ServiceWorkerContainer { throw new Error('Local HTML accessed service workers'); },
            scriptURL: 'https://keewebx.app/service-worker.js',
            reload: () => { throw new Error('Local HTML reloaded'); }, canReload: () => true };
        expect(await checkStartupUpdate(options)).toBe('continue');
    } finally {
        if (original) Object.defineProperty(globalThis, 'location', original);
        else Reflect.deleteProperty(globalThis, 'location');
    }
});

test('a hosted build cannot check from another origin', async () => {
    for (const host of ['https://example.test', 'https://keewebx.app.example.test', 'https://keewebx.app:8443']) {
        const f = fixture(host);
        f.registration.waiting = f.waiting;
        expect(await checkStartupUpdate(f.options)).toBe('continue');
        expect(f.waiting.posts).toEqual([]);
        expect(f.updates()).toBe(0);
    }
});

test('a self-hosted startup checks its own HTTPS deployment and applies only a safe update', async () => {
    for (const path of ['/', '/team/next.html', '/vault/index.html']) {
        const f = fixture('https://vault.example.test:8443' + path, false);
        expect(await checkStartupUpdate(f.options)).toBe('continue');
        expect(f.updates()).toBe(1);
        f.registration.waiting = f.waiting;
        const checking = checkStartupUpdate(f.options);
        await settle();
        expect(f.waiting.posts).toEqual([{ type: 'skip-waiting' }]);
        f.activate();
        expect(await checking).toBe('reloading');
        expect(f.reloads()).toBe(1);
    }
});

test('self-hosted startup never registers or asks a different worker for an update', async () => {
    const f = fixture('https://vault.test/base/next.html', false);
    for (const url of ['https://keewebx.app/service-worker.js', 'https://vault.test/service-worker.js',
        'https://vault.test/base/connect-port/worker.js', f.options.scriptURL + '?v=1']) {
        expect(await checkStartupUpdate({ ...f.options, scriptURL: url })).toBe('continue');
    }
    for (const baseURI of ['https://other.test/base/', 'https://vault.test/sibling/', 'https://vault.test/']) {
        Object.defineProperty(globalThis, 'document', { configurable: true, value: { baseURI } });
        expect(await checkStartupUpdate({ ...f.options, scriptURL: baseURI + 'service-worker.js' })).toBe('continue');
    }
    expect(f.registrations()).toBe(0);
    expect(f.updates()).toBe(0);
});

test('bundled Classic bookmarks can still use their own deployment worker', async () => {
    for (const path of ['classic/', 'classic/index.html?file=example#/recent']) {
        const f = fixture('https://vault.test/base/', false);
        Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(path, document.baseURI) });
        expect(await checkStartupUpdate(f.options)).toBe('continue');
        expect(f.updates()).toBe(1);
    }
});

test('self-hosted checks require a secure top-level page with a normal storage namespace', async () => {
    for (const mode of ['http', 'loopback', 'insecure', 'frame', 'namespace']) {
        const base = mode === 'loopback' ? 'http://localhost:9000/' :
            mode === 'http' ? 'http://vault.test/' : 'https://vault.test/';
        const f = fixture(base, false);
        if (mode === 'insecure') Object.assign(window, { isSecureContext: false });
        if (mode === 'frame') Object.defineProperty(window, 'top', { value: {} });
        if (mode === 'namespace') Object.defineProperty(globalThis, '__KW_STORAGE_NAMESPACE__',
            { configurable: true, value: 'isolated' });
        expect(await checkStartupUpdate(f.options)).toBe('continue');
        expect(f.registrations()).toBe(0);
        expect(f.updates()).toBe(0);
    }
});
