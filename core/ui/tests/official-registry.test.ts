import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { officialCatalogLimit, signedOfficialBytes } from 'extension-contract/official';
import { sha256Hex } from 'extension-contract/signed-directory';
import languageExample from '../../extension-sdk/examples/official-language.json';
import theme from '../../extension-sdk/examples/official-theme.json';
import { OfficialRegistry } from '../src/extension-host/official-registry';
import type { OfficialStore, SavedRegistry } from '../src/extension-host/official-store';

// Keep the simulated upgrade path independent of the published translation version.
const language = { ...languageExample, version: '1.0.0' };
const encoder = new TextEncoder();
const original = { fetch, location: globalThis.location };
const registries: OfficialRegistry[] = [];

afterEach(() => {
    for (const instance of registries.splice(0)) instance.dispose();
    Object.assign(globalThis, original);
    setSystemTime();
});

async function fixture() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const spki = Buffer.from(await crypto.subtle.exportKey('spki', keys.publicKey)).toString('base64url');
    const roots = new Map([['official', spki]]);
    const disk = {
        value: undefined as SavedRegistry | undefined,
        fail: false,
        async read() { return structuredClone(this.value); },
        async write(next: SavedRegistry, signal: AbortSignal, expiry?: number) {
            if (this.fail) throw new Error('sensitive details');
            if (signal.aborted || (this.value?.revision ?? 0) !== next.revision - 1 || expiry && expiry <= Date.now()) return false;
            this.value = structuredClone(next);
            return true;
        }
    } satisfies OfficialStore & { value?: SavedRegistry; fail: boolean };
    const requests: { url: URL; options: RequestInit }[] = [];
    const files = new Map<string, Uint8Array<ArrayBuffer>>();
    const server = {
        intercept: undefined as ((url: URL) => Response | Promise<Response>) | undefined,
        async fetch(url: URL, options: RequestInit) {
            requests.push({ url, options });
            return server.intercept ? server.intercept(url) : new Response(files.get(url.pathname));
        }
    };
    Object.assign(globalThis, { location: new URL('https://example.test/app'), fetch: server.fetch });
    async function open(languageToRestore?: () => string | undefined,
        themeMigration?: { pending(): string | undefined; finish(): void }) {
        const registry = new OfficialRegistry({ roots, hostVersion: '0.5.0', bundledLocales: ['en-US', 'fr-FR'], store: disk, languageToRestore, themeMigration });
        registries.push(registry);
        await registry.start();
        return registry;
    }
    async function serve(sequence: number, packs: (typeof language | typeof theme)[], withdrawn: string[] = []) {
        const entries = await Promise.all(packs.map(async pack => {
            const { id, name, kind, version, notes, data, ...rest } = pack;
            const bytes = encoder.encode(JSON.stringify(pack));
            const sha256 = await sha256Hex(bytes);
            files.set('/official-packs/packages/' + sha256 + '.kwx.json', bytes);
            return { id, name, kind, version, notes, sha256, bytes: bytes.length,
                locale: 'locale' in data ? data.locale : undefined,
                minHostVersion: 'minHostVersion' in rest ? rest.minHostVersion : undefined };
        }));
        const payload = encoder.encode(JSON.stringify({
            schemaVersion: 1, sequence, publishedAt: Date.now(), expiresAt: Date.now() + 60_000, entries, withdrawn
        }));
        const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, signedOfficialBytes(payload));
        files.set('/official-packs/catalog.json', encoder.encode(JSON.stringify({
            keyId: 'official', payload: Buffer.from(payload).toString('base64url'), signature: Buffer.from(signature).toString('base64url')
        })));
        return entries.map(entry => entry.sha256);
    }
    return { disk, open, serve, requests, server, files };
}

function idle(registry: OfficialRegistry) {
    if (!registry.state.busy) return Promise.resolve();
    return new Promise<void>(resolve => {
        const unsubscribe = registry.subscribe(() => {
            if (!registry.state.busy) { unsubscribe(); resolve(); }
        });
    });
}

const v2 = { ...language, version: '2.0.0' };
const id = language.id;

test('no background request before consent, then bounded same-origin downloads and durable explicit theme selection', async () => {
    const { open, serve, requests } = await fixture();
    const registry = await open();
    expect(registry.state.ready).toBe(true);
    expect(requests).toHaveLength(0);
    const [hash] = await serve(1, [theme]);
    await registry.refresh();
    await registry.install(theme.id);
    expect(registry.state.installed[0]).toMatchObject({ enabled: true, autoUpdate: true, canRollback: false });
    expect(registry.state.themeId).toBeUndefined();
    expect(requests.map(({ url }) => url.href)).toEqual([
        'https://example.test/official-packs/catalog.json',
        'https://example.test/official-packs/packages/' + hash + '.kwx.json'
    ]);
    for (const { options } of requests) expect(options).toMatchObject({
        redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'same-origin', cache: 'no-store'
    });
    await registry.selectTheme(theme.id);
    await registry.setAutoUpdate(theme.id, false);
    registry.dispose();
    const next = await open();
    expect(next.state.themeId).toBe(theme.id);
    await next.setEnabled(theme.id, false);
    expect(next.state.themeId).toBeUndefined();
    await next.selectTheme(theme.id);
    expect(next.state.error).toBe('conflict');
    await next.setEnabled(theme.id, true);
    await next.selectTheme(theme.id);
    await next.uninstall(theme.id);
    expect(next.state.themeId).toBeUndefined();
    expect((await open()).state.installed).toEqual([]);
    expect(requests).toHaveLength(2);
});

test('offline startup and Marketplace use cached packs without requests, then refresh works online', async () => {
    const { open, serve, requests } = await fixture();
    const first = await open();
    await serve(1, [language, theme]);
    await first.refresh();
    await first.install(id);
    first.dispose();
    requests.length = 0;
    const originalOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    try {
        const registry = await open();
        await idle(registry);
        await registry.refresh();
        await registry.install(theme.id);
        expect(requests).toHaveLength(0);
        expect(registry.state.error).toBe('network');
        expect(registry.state.installed.map(item => item.pack.id)).toEqual([id]);
        Object.defineProperty(navigator, 'onLine', { value: true });
        await registry.refresh();
        expect(requests.map(({ url }) => url.pathname)).toEqual(['/official-packs/catalog.json']);
        expect(registry.state.error).toBeUndefined();
    } finally {
        if (originalOnline) Object.defineProperty(navigator, 'onLine', originalOnline);
        else Reflect.deleteProperty(navigator, 'onLine');
    }
});

test('manual refresh leaves versions alone, startup installs eligible updates and rollback pins the previous copy', async () => {
    const { open, serve, requests } = await fixture();
    const registry = await open();
    await serve(1, [language, theme]);
    await registry.refresh();
    await registry.install(id);
    await registry.install(theme.id);
    await registry.setEnabled(theme.id, false);
    await serve(2, [v2, { ...theme, version: '2.0.0', data: { ...theme.data, version: '2.0.0' } }]);
    await registry.refresh();
    expect(registry.state.installed[0].pack.version).toBe('1.0.0');
    registry.dispose();
    const next = await open();
    await idle(next);
    expect(next.state.installed[0]).toMatchObject({ pack: { version: '2.0.0' }, canRollback: true });
    expect(next.state.installed[1]).toMatchObject({ enabled: false, pack: { version: '1.0.0' } });
    await next.rollback(id);
    next.dispose();
    requests.length = 0;
    const restored = await open();
    expect(restored.state.installed[0]).toMatchObject({ pack: { version: '1.0.0' }, autoUpdate: false, canRollback: false });
    expect(requests).toHaveLength(0);
});

test('failed verification, truncated and oversized responses or storage failures leave installed bytes and controls untouched', async () => {
    const { disk, open, serve, server } = await fixture();
    const registry = await open();
    await serve(1, [language]);
    await registry.refresh();
    await registry.install(id);
    await serve(2, [v2]);
    await registry.refresh();
    const saved = disk.value;
    for (const response of [
        new Response('{}'), new Response(' '.repeat(officialCatalogLimit + 1)),
        new Response('{}', { headers: { 'Content-Length': String(officialCatalogLimit + 1) } })
    ]) {
        server.intercept = () => response;
        await registry.install(id);
        expect(registry.state.error).toBe('verification');
    }
    server.intercept = undefined;
    disk.fail = true;
    await registry.install(id);
    expect(registry.state.error).toBe('storage');
    expect(registry.state.installed[0]).toMatchObject({ pack: { version: '1.0.0' }, canRollback: false });
    expect(disk.value).toBe(saved);
});

test('cached receipts survive expiration offline, damaged active bytes fall back and damaged previous copies are never used', async () => {
    const { disk, open, serve, requests } = await fixture();
    const registry = await open();
    await serve(1, [language]);
    await registry.refresh();
    await registry.install(id);
    await registry.setAutoUpdate(id, false);
    await serve(2, [v2]);
    await registry.refresh();
    await registry.install(id);
    registry.dispose();
    requests.length = 0;
    setSystemTime(Date.now() + 3600_000);
    const offline = await open();
    expect(offline.state.installed[0]).toMatchObject({ pack: { version: '2.0.0' }, canRollback: true });
    expect(offline.state.catalog).toEqual([]);
    await offline.install(id);
    expect(offline.state.error).toBe('expired');
    offline.dispose();
    const copy = disk.value!.installed[0];
    copy.current.bytes[0] ^= 1;
    const fallback = await open();
    expect(fallback.state.installed[0]).toMatchObject({ pack: { version: '1.0.0' }, canRollback: false });
    fallback.dispose();
    copy.previous!.bytes[0] ^= 1;
    expect((await open()).state.installed).toEqual([]);
    expect(requests).toHaveLength(0);
});

test('withdrawals remove cached copies permanently and a stale signed catalog cannot reset the checkpoint', async () => {
    const { open, serve } = await fixture();
    const registry = await open();
    const [first] = await serve(1, [language]);
    await registry.refresh();
    await registry.install(id);
    await registry.setAutoUpdate(id, false);
    const [second] = await serve(2, [v2]);
    await registry.refresh();
    await registry.install(id);
    await serve(3, [], [second]);
    await registry.refresh();
    expect(registry.state.error).toBe('withdrawn');
    expect(registry.state.installed[0]).toMatchObject({ pack: { version: '1.0.0' }, canRollback: false });
    registry.dispose();
    const restored = await open();
    await serve(2, [v2]);
    await restored.refresh();
    expect(restored.state.error).toBe('verification');
    await serve(4, [v2], [first]);
    await restored.refresh();
    expect(restored.state.installed).toEqual([]);
    expect(restored.state.catalog).toEqual([]);
    await restored.install(id);
    expect(restored.state.error).toBe('withdrawn');
});

test('bundled and disabled locales, locale changes, incompatible versions and downgrades are rejected before download', async () => {
    const { open, serve, requests } = await fixture();
    const registry = await open();
    await serve(1, [language]);
    await registry.refresh();
    await registry.install(id);
    await registry.setEnabled(id, false);
    let sequence = 1;
    for (const pack of [
        { ...v2, data: { ...v2.data, locale: 'fr-FR' } },
        { ...v2, data: { ...v2.data, locale: 'it-CH' } },
        { ...v2, id: 'official.language.other' },
        { ...v2, minHostVersion: '1.0.0' },
        { ...v2, version: '0.5.2' },
        { ...v2, version: '1.0.0' }
    ]) {
        await serve(++sequence, [pack]);
        await registry.refresh();
        const count = requests.length;
        await registry.install(pack.id);
        expect(registry.state.error).toBe('minHostVersion' in pack ? 'incompatible' : 'conflict');
        expect(requests).toHaveLength(count);
    }
});

test('a late download cannot resurrect a pack removed from another tab or supersede newer user choices', async () => {
    const { open, serve, server, files, disk } = await fixture();
    const a = await open();
    await serve(1, [language]);
    await a.refresh();
    await a.install(id);
    await a.setAutoUpdate(id, false);
    await serve(2, [v2]);
    await a.refresh();
    const b = await open();
    let finish!: () => void;
    server.intercept = url => new Promise(resolve => { finish = () => resolve(new Response(files.get(url.pathname))); });
    const stale = a.install(id);
    await a.setEnabled(id, false);
    finish();
    await stale;
    expect(a.state.installed[0]).toMatchObject({ enabled: false, pack: { version: '1.0.0' } });
    const late = b.install(id);
    await a.uninstall(id);
    finish();
    await late;
    expect(b.state.error).toBe('conflict');
    expect(disk.value?.installed).toEqual([]);
    expect(b.state.installed).toEqual([]);
});

test('untrusted origins, missing roots and redirects never bootstrap a pack', async () => {
    const { open, requests, server } = await fixture();
    const unavailable = new OfficialRegistry({ roots: new Map(), hostVersion: '0.5.0', bundledLocales: [] });
    await unavailable.start();
    expect(unavailable.state.configured).toBe(false);
    for (const url of ['http://example.test', 'file:///app.html', 'http://localhost.example.test']) {
        Object.assign(globalThis, { location: new URL(url) });
        const registry = await open();
        expect(registry.state.configured).toBe(false);
        await registry.refresh();
    }
    expect(requests).toHaveLength(0);
    Object.assign(globalThis, { location: new URL('http://127.0.0.1:8123/') });
    const registry = await open();
    server.intercept = () => Response.redirect('https://example.net/');
    await registry.refresh();
    expect(registry.state.error).toBe('network');
    expect(registry.state.installed).toEqual([]);
});

test('a broadcast invalidation causes another tab to reload committed state before editing', async () => {
    const { open, serve, disk } = await fixture();
    const writer = await open();
    const reader = await open();
    await serve(1, [language]);
    await writer.refresh();
    const observed = new Promise<void>(resolve => {
        const stop = reader.subscribe(() => {
            if (reader.state.installed.length) { stop(); resolve(); }
        });
    });
    await writer.install(id);
    await observed;
    expect(reader.state.installed[0].pack.id).toBe(id);
    expect(disk.value?.installed).toHaveLength(1);
    await reader.setAutoUpdate(id, false);
    expect(disk.value?.installed[0].autoUpdate).toBe(false);
});

test('a damaged catalog cannot turn cached bytes into trusted packs or reset the last accepted sequence', async () => {
    const { open, serve, disk } = await fixture();
    const registry = await open();
    await serve(3, [language]);
    await registry.refresh();
    await registry.install(id);
    registry.dispose();
    disk.value = { ...disk.value!, latest: { ...disk.value!.latest, text: '{}' } };
    const damaged = await open();
    expect(damaged.state.installed).toEqual([]);
    expect(damaged.state.error).toBe('verification');
    await serve(2, [language]);
    await damaged.refresh();
    expect(damaged.state.error).toBe('verification');
    expect(damaged.state.catalog).toEqual([]);
    await serve(4, [language]);
    await damaged.refresh();
    expect(damaged.state.catalog[0].id).toBe(id);
});

test('online checks never cancel explicit actions and user changes supersede pending automatic downloads', async () => {
    const { open, serve, server, files, requests } = await fixture();
    const registry = await open();
    await serve(1, [language]);
    await registry.refresh();
    await registry.install(id);
    await serve(2, [v2]);
    let finish!: () => void;
    server.intercept = url => new Promise(resolve => { finish = () => resolve(new Response(files.get(url.pathname))); });
    const explicit = registry.refresh();
    const count = requests.length;
    globalThis.dispatchEvent(new Event('online'));
    expect(requests).toHaveLength(count);
    finish();
    await explicit;
    expect(registry.state.catalog[0].version).toBe('2.0.0');
    const started = new Promise<void>(resolve => {
        server.intercept = url => url.pathname.endsWith('/catalog.json') ? new Response(files.get(url.pathname)) :
            new Promise(complete => { finish = () => complete(new Response(files.get(url.pathname))); resolve(); });
    });
    globalThis.dispatchEvent(new Event('online'));
    await started;
    const signal = requests.at(-1)!.options.signal;
    await registry.setAutoUpdate(id, false);
    expect(signal?.aborted).toBe(true);
    finish();
    expect(registry.state.installed[0]).toMatchObject({ pack: { version: '1.0.0' }, autoUpdate: false });
    expect(registry.state.error).toBeUndefined();
});

test('a storage failure cannot leave a verified withdrawal active and the next refresh persists the removal', async () => {
    const { open, serve, disk } = await fixture();
    const registry = await open();
    const [digest] = await serve(1, [theme]);
    await registry.refresh();
    await registry.install(theme.id);
    await registry.selectTheme(theme.id);
    await serve(2, [], [digest]);
    disk.fail = true;
    await registry.refresh();
    expect(registry.state.error).toBe('storage');
    expect(registry.state.themeId).toBeUndefined();
    expect(registry.state.installed).toEqual([]);
    disk.fail = false;
    await registry.refresh();
    expect(disk.value?.withdrawn).toContain(digest);
    expect(disk.value?.installed).toEqual([]);
});

test('a catalog expiring while the package is in flight cannot authorize a new installation', async () => {
    const { open, serve, server, files, disk } = await fixture();
    const registry = await open();
    await serve(1, [language]);
    await registry.refresh();
    server.intercept = url => {
        setSystemTime(Date.now() + 120_000);
        return new Response(files.get(url.pathname));
    };
    await registry.install(id);
    expect(registry.state.error).toBe('expired');
    expect(disk.value?.installed).toEqual([]);
});

test('automatic checks update all eligible packs from the same cached catalog and preserve the selected theme', async () => {
    const { open, serve } = await fixture();
    const registry = await open();
    await serve(1, [language, theme]);
    await registry.refresh();
    await registry.install(id);
    await registry.install(theme.id);
    await registry.selectTheme(theme.id);
    await serve(2, [v2, { ...theme, version: '2.0.0', data: { ...theme.data, version: '2.0.0' } }]);
    await registry.refresh();
    registry.dispose();
    const restored = await open();
    await idle(restored);
    expect(restored.state.error).toBeUndefined();
    expect(restored.state.installed.map(item => item.pack.version)).toEqual(['2.0.0', '2.0.0']);
    expect(restored.state.themeId).toBe(theme.id);
});

test('restore a previously bundled language once, retry failed downloads and respect disabled packs', async () => {
    const { open, serve, requests, server, files } = await fixture();
    const legacy = { ...language, id: 'official.language.es-es', data: { ...language.data, locale: 'es-ES' } };
    const [hash] = await serve(1, [legacy]);
    let desired: string | undefined = 'es-ES';
    const choice = () => desired;
    server.intercept = url => url.pathname.endsWith('.kwx.json') ? new Response('damaged') : new Response(files.get(url.pathname));
    const first = await open(choice);
    await idle(first);
    expect(first.state.error).toBe('verification');
    expect(first.state.installed).toHaveLength(0);
    server.intercept = undefined;
    await first.refresh();
    expect(first.state.installed.map(item => item.pack.id)).toEqual([legacy.id]);
    expect(requests.filter(({ url }) => url.pathname.includes(hash))).toHaveLength(2);
    await first.setEnabled(legacy.id, false);
    first.dispose();
    const again = await open(choice);
    await idle(again);
    expect(again.state.installed[0].enabled).toBe(false);
    expect(requests.filter(({ url }) => url.pathname.includes(hash))).toHaveLength(2);
    desired = undefined;
    await again.uninstall(legacy.id);
    await again.refresh();
    await again.refreshIfStale();
    expect(again.state.installed).toHaveLength(0);
    expect(requests.filter(({ url }) => url.pathname.endsWith('catalog.json'))).toHaveLength(3);
});

test('migration honors browser order and never auto-installs a newly available language', async () => {
    const { formerLanguage } = await import('../src/extension-host/language-migration');
    const it = { pack: language, enabled: true } as unknown as import('../src/extension-host/official-registry').InstalledPack;
    expect(formerLanguage(null, ['it-IT', 'es-MX'], [])).toBe('es-ES');
    expect(formerLanguage(null, ['it-IT', 'es-MX'], [it])).toBeUndefined();
    expect(formerLanguage(null, ['en-GB', 'de'], [])).toBeUndefined();
    expect(formerLanguage('de', ['fr'], [])).toBe('de-DE');
    expect(formerLanguage('it-IT', ['de'], [])).toBeUndefined();
    expect(formerLanguage('fr-CA', ['de'], [])).toBe('fr-FR');
});

test('language and theme restoration fail independently, and a removed theme stays removed', async () => {
    const { open, serve, server, files, disk } = await fixture();
    const [hash] = await serve(1, [language, theme]);
    let pending: string | undefined = theme.id;
    const migration = { pending: () => pending, finish: () => { pending = undefined; } };
    server.intercept = url => url.pathname.includes(hash) ? new Response('damaged') : new Response(files.get(url.pathname));
    const registry = await open(() => language.data.locale, migration);
    await idle(registry);
    expect(registry.state.error).toBe('verification');
    expect(disk.value?.themeId).toBe(theme.id);
    expect(pending).toBeUndefined();
    expect(registry.state.installed.map(item => item.pack.id)).toEqual([theme.id]);
    server.intercept = undefined;
    await registry.refresh();
    expect(registry.state.installed.map(item => item.pack.id)).toEqual([theme.id, language.id]);
    await registry.uninstall(theme.id);
    await registry.refresh();
    expect(registry.state.installed.map(item => item.pack.id)).toEqual([language.id]);
    expect(registry.state.themeId).toBeUndefined();
});

test('an offline user can cancel theme restoration without installing anything', async () => {
    const { open, serve, server, requests } = await fixture();
    await serve(1, [theme]);
    let pending: string | undefined = theme.id;
    server.intercept = () => new Response('', { status: 503 });
    const registry = await open(undefined, { pending: () => pending, finish: () => { pending = undefined; } });
    await idle(registry);
    expect(registry.state.pendingThemeId).toBe(theme.id);
    await registry.selectTheme(null);
    expect(registry.state.pendingThemeId).toBeUndefined();
    server.intercept = undefined;
    await registry.refresh();
    expect(requests.filter(item => item.url.pathname.endsWith('.kwx.json'))).toHaveLength(0);
});
