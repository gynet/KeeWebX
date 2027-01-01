import {
    OfficialCatalogError, officialCatalogLimit, officialPackLimit, verifyOfficialCatalog, verifyOfficialPack,
    type OfficialEntry, type OfficialPack, type VerifiedCatalog
} from 'extension-contract/official';
import { compareExtensionVersions } from 'extension-contract/versions';
import {
    officialStore, officialStoreName, type CatalogProof, type OfficialStore, type SavedRegistry, type SavedVersion
} from './official-store';

interface Options {
    roots: ReadonlyMap<string, string>;
    hostVersion: string;
    bundledLocales: readonly string[];
    store?: OfficialStore;
    /** Only a previously selected language that moved out of the app bundle. */
    languageToRestore?: () => string | undefined;
    themeMigration?: { pending(): string | undefined; finish(): void };
}

export interface InstalledPack {
    readonly pack: OfficialPack;
    readonly enabled: boolean;
    readonly autoUpdate: boolean;
    readonly canRollback: boolean;
}

type Failure = 'network' | 'storage' | 'verification' | 'expired' | 'withdrawn' | 'incompatible' | 'conflict';

export interface OfficialRegistryState {
    readonly configured: boolean;
    readonly ready: boolean;
    readonly busy: boolean;
    readonly error?: Failure;
    readonly installed: readonly InstalledPack[];
    readonly catalog: readonly OfficialEntry[];
    readonly themeId?: string;
    readonly pendingThemeId?: string;
}

interface Version {
    source: SavedVersion;
    entry: OfficialEntry;
    pack: OfficialPack;
}
interface Item {
    current: Version;
    previous?: Version;
    enabled: boolean;
    autoUpdate: boolean;
}
interface Registry {
    revision: number;
    latest?: CatalogProof;
    catalog?: VerifiedCatalog;
    withdrawn: readonly string[];
    installed: readonly Item[];
    themeId?: string;
}

const maxInstalled = 24;
const day = 24 * 60 * 60 * 1000;
const automatic = (item: Item) => item.enabled && item.autoUpdate;
const empty = (): Registry => ({ revision: 0, withdrawn: [], installed: [] });

class RegistryError extends Error {
    constructor(readonly code: Failure) { super(code); }
}

function failure(error: unknown): Failure {
    if (error instanceof RegistryError) return error.code;
    if (error instanceof OfficialCatalogError && (error.code === 'expired' || error.code === 'withdrawn')) return error.code;
    return 'verification';
}

function allowedOrigin() {
    if (!globalThis.location || globalThis.isSecureContext === false || !globalThis.crypto?.subtle) return false;
    return location.protocol === 'https:' || location.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

async function download(path: string, limit: number, signal: AbortSignal) {
    // Opening Marketplace also exposes local tools such as backup recovery.
    if (globalThis.navigator?.onLine === false) throw new RegistryError('network');
    const url = new URL('/official-packs/' + path, location.origin);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 15_000);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    signal.addEventListener('abort', abort, { once: true });
    try {
        signal.throwIfAborted();
        const response = await fetch(url, {
            signal: controller.signal, mode: 'same-origin', redirect: 'error', credentials: 'omit',
            referrerPolicy: 'no-referrer', cache: 'no-store'
        });
        if (!response.ok || response.redirected || response.url && response.url !== url.href || !response.body) {
            throw new RegistryError('network');
        }
        if (Number(response.headers.get('Content-Length')) > limit) throw new RegistryError('verification');
        // Also enforce the bound on the decoded body for chunked/compressed responses.
        const buffer = new Uint8Array(limit);
        reader = response.body.getReader();
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return buffer.slice(0, size);
            if (size + value.byteLength > limit) throw new RegistryError('verification');
            buffer.set(value, size);
            size += value.byteLength;
        }
    } catch (error) {
        if (error instanceof RegistryError) throw error;
        throw new RegistryError('network');
    } finally {
        void reader?.cancel().catch(() => {});
        reader?.releaseLock();
        abort();
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
    }
}

function activeTheme(items: readonly Item[], id?: string) {
    return items.some(item => item.enabled && item.current.pack.kind === 'theme' && item.current.pack.id === id) ? id : undefined;
}

// A withdrawn or damaged current version can only fall back to the verified
// previous copy. Never expose a withdrawn backup as a rollback option.
function retained(items: readonly Item[], withdrawn: readonly string[]) {
    const kept: Item[] = [];
    for (const item of items) {
        const previous = item.previous && !withdrawn.includes(item.previous.entry.sha256) ? item.previous : undefined;
        if (!withdrawn.includes(item.current.entry.sha256)) kept.push({ ...item, previous });
        else if (previous) kept.push({ ...item, current: previous, previous: undefined });
    }
    return kept;
}

export class OfficialRegistry {
    private readonly store: OfficialStore;
    private readonly listeners = new Set<() => void>();
    private readonly roots: ReadonlyMap<string, string>;
    private readonly locales: Set<string>;
    private snapshot: OfficialRegistryState;
    private data: Registry = empty();
    private started?: Promise<void>;
    private channel?: BroadcastChannel;
    private operation?: AbortController;
    private disposed = false;
    private lastCheck = 0;

    constructor(private readonly options: Options) {
        this.store = options.store ?? officialStore;
        this.roots = new Map(options.roots);
        this.locales = new Set(options.bundledLocales);
        this.snapshot = {
            configured: this.roots.size > 0 && allowedOrigin(), ready: false, busy: false, installed: [], catalog: []
        };
    }

    get state(): OfficialRegistryState { return this.snapshot; }

    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private publish(changes: Partial<OfficialRegistryState>) {
        if (this.disposed) return;
        this.snapshot = { ...this.snapshot, ...changes, pendingThemeId: this.pendingTheme() };
        for (const listener of this.listeners) listener();
    }

    private apply(data: Registry, error?: Failure) {
        this.data = data;
        const catalog = data.catalog;
        this.publish({
            error, themeId: data.themeId,
            installed: data.installed.map(({ current, previous, enabled, autoUpdate }) =>
                ({ pack: current.pack, enabled, autoUpdate, canRollback: !!previous })),
            catalog: catalog && catalog.expiresAt > Date.now() ? catalog.entries.filter(entry =>
                !data.withdrawn.includes(entry.sha256) && (!entry.locale || !this.locales.has(entry.locale))) : []
        });
    }

    start() {
        return this.started ??= this.initialize();
    }

    private async initialize() {
        if (!this.disposed && this.state.configured) {
            try {
                this.channel = new BroadcastChannel(officialStoreName);
                this.channel.onmessage = event => {
                    if (Number.isSafeInteger(event.data) && event.data > this.data.revision) void this.reload();
                };
            } catch { /* Resume also reloads persisted changes. */ }
            globalThis.addEventListener?.('pageshow', this.resume);
            globalThis.addEventListener?.('online', this.online);
            globalThis.document?.addEventListener('visibilitychange', this.resume);
            await this.reload();
        }
        if (this.state.configured && !this.state.error && !this.pendingTheme()) this.options.themeMigration?.finish();
        this.publish({ ready: true });
        this.checkAutomatically();
    }

    private readonly resume = async () => {
        if (globalThis.document?.hidden) return;
        await this.reload();
        if (Date.now() - this.lastCheck >= day) this.checkAutomatically();
    };

    private readonly online = () => this.checkAutomatically();

    private pendingTheme() {
        if (!this.state.configured || this.data.themeId) return;
        const id = this.options.themeMigration?.pending();
        if (id && !this.data.installed.some(item => item.current.pack.id === id)) return id;
    }

    private missingLanguage() {
        const locale = this.options.languageToRestore?.();
        if (!locale || this.locales.has(locale) ||
            this.data.installed.some(item => item.current.entry.locale === locale)) return;
        return locale;
    }

    private checkAutomatically() {
        if (!this.disposed && this.state.configured && this.state.ready && !this.state.busy &&
            (this.data.installed.some(automatic) || this.missingLanguage() || this.pendingTheme())) {
            this.lastCheck = Date.now();
            void this.run(signal => this.check(signal, true));
        }
    }

    dispose() {
        this.disposed = true;
        this.operation?.abort();
        this.channel?.close();
        globalThis.removeEventListener?.('pageshow', this.resume);
        globalThis.removeEventListener?.('online', this.online);
        globalThis.document?.removeEventListener('visibilitychange', this.resume);
        this.listeners.clear();
    }

    private readonly reload = async () => {
        try {
            const saved = await this.store.read();
            if (!saved || saved.revision <= this.data.revision || this.disposed) return;
            const { data, error } = await this.restore(saved);
            if (saved.revision > this.data.revision && !this.disposed) this.apply(data, error);
        } catch { this.publish({ error: 'storage' }); }
    };

    private async restore(saved: SavedRegistry) {
        const data = { ...empty(), revision: saved.revision };
        if (!Number.isSafeInteger(saved.revision) || saved.revision < 1 ||
            !Array.isArray(saved.installed) || saved.installed.length > maxInstalled ||
            !Array.isArray(saved.withdrawn) || !saved.withdrawn.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) {
            throw new RegistryError('storage');
        }
        // Retain the anti-rollback floor and withdrawals even when the cached
        // envelope is damaged or this build no longer trusts its signing key.
        if (!Number.isSafeInteger(saved.latest?.sequence) || saved.latest.sequence < 1 ||
            typeof saved.latest.digest !== 'string' || !/^[a-f0-9]{64}$/.test(saved.latest.digest)) {
            throw new RegistryError('storage');
        }
        data.latest = saved.latest;
        data.withdrawn = saved.withdrawn;

        // Expiration gates new installs. For a previously installed version,
        // recheck the signed publication window as of the original acceptance.
        const catalogs = new Map<CatalogProof, VerifiedCatalog>();
        const verify = async (proof: CatalogProof) => {
            if (typeof proof?.text !== 'string' || !Number.isSafeInteger(proof.checkedAt) || proof.checkedAt < 1 ||
                proof.checkedAt > Date.now() + 600_000) throw new RegistryError('verification');
            const catalog = catalogs.get(proof) ?? await verifyOfficialCatalog(proof.text, this.roots, undefined, proof.checkedAt);
            if (catalog.digest !== proof.digest || catalog.sequence !== proof.sequence) throw new RegistryError('verification');
            catalogs.set(proof, catalog);
            return catalog;
        };
        let latest: VerifiedCatalog;
        try {
            latest = await verify(saved.latest);
        } catch {
            return { data, error: 'verification' as const };
        }
        data.catalog = latest;
        data.withdrawn = [...new Set([...saved.withdrawn, ...latest.withdrawn])];
        let error: Failure | undefined;
        const version = async (source: SavedVersion | undefined, id: string) => {
            if (!source) return;
            try {
                const { proof, bytes } = source;
                if (!(bytes instanceof Uint8Array) || bytes.length > officialPackLimit) throw new RegistryError('verification');
                const catalog = await verify(proof);
                const entry = catalog.entries.find(entry => entry.id === id);
                if (!entry || catalog.sequence > latest.sequence ||
                    catalog.sequence === latest.sequence && catalog.digest !== latest.digest) throw new RegistryError('verification');
                if (data.withdrawn.includes(entry.sha256)) throw new RegistryError('withdrawn');
                const pack = await verifyOfficialPack(bytes, entry, catalog, this.options.hostVersion, proof.checkedAt);
                return { entry, pack, source };
            } catch (reason) { error = failure(reason); }
        };
        const installed: Item[] = [];
        const locales = new Set(this.locales);
        for (const item of saved.installed) {
            if (!item || typeof item.enabled !== 'boolean' || typeof item.autoUpdate !== 'boolean' ||
                installed.some(other => other.current.pack.id === item.id)) continue;
            const current = await version(item.current, item.id);
            const previous = await version(item.previous, item.id);
            const active = current ?? previous;
            if (!active) continue;
            if (active.entry.locale) {
                if (locales.has(active.entry.locale)) continue;
                locales.add(active.entry.locale);
            }
            const backup = current && previous && previous.entry.locale === current.entry.locale &&
                compareExtensionVersions(previous.pack.version, current.pack.version) < 0 ? previous : undefined;
            installed.push({ current: active, previous: backup, enabled: item.enabled, autoUpdate: item.autoUpdate });
        }
        data.installed = installed;
        data.themeId = activeTheme(installed, saved.themeId);
        return { data, error };
    }

    private async run(task: (signal: AbortSignal) => Promise<void>) {
        if (!this.state.ready) await this.start();
        if (this.disposed || !this.state.configured) return;
        this.operation?.abort();
        const request = this.operation = new AbortController();
        this.publish({ busy: true, error: undefined });
        try {
            await task(request.signal);
        } catch (reason) {
            if (request.signal.aborted) return;
            const error = failure(reason);
            if (error === 'conflict') await this.reload();
            if (!request.signal.aborted) this.publish({ error });
        } finally {
            if (this.operation === request) {
                this.operation = undefined;
                this.publish({ busy: false });
            }
        }
    }

    private async commit(next: Registry, signal: AbortSignal, expiresAt?: number) {
        signal.throwIfAborted();
        if (this.data.revision !== next.revision || !next.latest) throw new RegistryError('conflict');
        const revision = next.revision + 1;
        const themeId = activeTheme(next.installed, next.themeId);
        const saved: SavedRegistry = {
            revision, latest: next.latest, withdrawn: next.withdrawn, themeId,
            installed: next.installed.map(({ current, previous, enabled, autoUpdate }) => ({
                id: current.pack.id, current: current.source, previous: previous?.source, enabled, autoUpdate
            }))
        };
        const written = await this.store.write(saved, signal, expiresAt).catch(() => { throw new RegistryError('storage'); });
        if (!written) throw new RegistryError(expiresAt && expiresAt <= Date.now() ? 'expired' : 'conflict');
        if (this.disposed) return;
        if (revision > this.data.revision) this.apply({ ...next, revision, themeId });
        try { this.channel?.postMessage(revision); } catch { /* Readers also check on resume. */ }
    }

    async refreshIfStale() {
        if (!this.state.busy && (!this.lastCheck || Date.now() - this.lastCheck >= 5 * 60_000 ||
            (this.data.catalog && this.data.catalog.expiresAt <= Date.now()))) await this.refresh();
    }

    refresh() { return this.run(signal => this.check(signal, false)); }

    private async check(signal: AbortSignal, update: boolean) {
        const before = this.data;
        const bytes = await download('catalog.json', officialCatalogLimit, signal);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const checkedAt = Date.now();
        const catalog = await verifyOfficialCatalog(text, this.roots, before.latest, checkedAt);
        const withdrawn = [...new Set([...before.withdrawn, ...catalog.withdrawn])];
        const installed = retained(before.installed, withdrawn);
        const removed = before.installed.some(item => withdrawn.includes(item.current.entry.sha256));
        let revision = before.revision;
        if (catalog.digest !== before.catalog?.digest) {
            const latest = { text, checkedAt, sequence: catalog.sequence, digest: catalog.digest };
            const next = { ...before, latest, catalog, withdrawn, installed };
            try {
                await this.commit(next, signal, catalog.expiresAt);
                revision++;
            } catch (reason) {
                // A full disk must not keep revoked content active in this tab.
                // Retry storing this catalog on the next successful check.
                if (!signal.aborted && this.data === before && failure(reason) === 'storage' &&
                    (removed || before.installed.some(item => item.previous && withdrawn.includes(item.previous.entry.sha256)))) {
                    this.apply({ ...next, catalog: undefined, themeId: activeTheme(installed, next.themeId) });
                }
                throw reason;
            }
        }
        this.lastCheck = checkedAt;
        let error: Failure | undefined = removed ? 'withdrawn' : undefined;
        if (update) for (const item of installed.filter(automatic)) {
            signal.throwIfAborted();
            const entry = catalog.entries.find(entry => entry.id === item.current.pack.id);
            if (!entry || compareExtensionVersions(entry.version, item.current.pack.version) <= 0) continue;
            if (this.data.revision !== revision) throw new RegistryError('conflict');
            try {
                await this.downloadPack(entry.id, signal);
                revision++;
            } catch (reason) {
                error = failure(reason);
                if (error === 'conflict' || error === 'storage') throw reason;
            }
        }
        // A legacy preference is not consent to replace a disabled or removed
        // pack. Re-read the choice after the network request, never change it.
        const locale = this.missingLanguage();
        const language = locale && catalog.entries.find(entry => entry.locale === locale);
        const theme = catalog.entries.find(entry => entry.kind === 'theme' && entry.id === this.pendingTheme());
        for (const entry of [language, theme]) {
            if (!entry || removed) continue;
            if (this.data.revision !== revision) throw new RegistryError('conflict');
            try {
                await this.downloadPack(entry.id, signal, true);
                revision++;
            } catch (reason) {
                error = failure(reason);
                if (error === 'conflict' || error === 'storage') throw reason;
            }
        }
        if (error) throw new RegistryError(error);
    }

    install(id: string) { return this.run(signal => this.downloadPack(id, signal)); }

    private async downloadPack(id: string, signal: AbortSignal, restoring = false) {
        const before = this.data;
        const { latest, catalog } = before;
        const entry = catalog?.entries.find(entry => entry.id === id);
        if (!latest || !catalog || !entry) throw new RegistryError('conflict');
        if (catalog.expiresAt <= Date.now()) throw new RegistryError('expired');
        if (before.withdrawn.includes(entry.sha256)) throw new RegistryError('withdrawn');
        if (entry.minHostVersion && compareExtensionVersions(this.options.hostVersion, entry.minHostVersion) < 0) {
            throw new RegistryError('incompatible');
        }
        const old = before.installed.find(item => item.current.pack.id === id);
        if (old && (old.current.entry.locale !== entry.locale || compareExtensionVersions(entry.version, old.current.pack.version) <= 0) ||
            entry.locale && (this.locales.has(entry.locale) || before.installed.some(item => item !== old && item.current.entry.locale === entry.locale))) {
            throw new RegistryError('conflict');
        }
        if (!old && before.installed.length >= maxInstalled) throw new RegistryError('storage');
        const bytes = await download('packages/' + entry.sha256 + '.kwx.json', entry.bytes, signal);
        const pack = await verifyOfficialPack(bytes, entry, catalog, this.options.hostVersion);
        const current = { entry, pack, source: { bytes, proof: latest } };
        const installed = old ? before.installed.map(item =>
            item === old ? { ...old, current, previous: old.current } : item) :
            [...before.installed, { current, enabled: true, autoUpdate: true }];
        // Persist the selected theme with its verified bytes in one transaction.
        // A choice made during the fetch takes precedence over migration.
        const select = restoring && pack.kind === 'theme' && this.pendingTheme() === id;
        await this.commit({ ...before, installed, themeId: select ? id : before.themeId }, signal, catalog.expiresAt);
        if (select) this.options.themeMigration?.finish();
    }

    private change(id: string, modify: (item: Item) => Item | undefined) {
        return this.run(async signal => {
            const before = this.data;
            const old = before.installed.find(item => item.current.pack.id === id);
            if (!old) throw new RegistryError('conflict');
            const replacement = modify(old);
            const installed = replacement ? before.installed.map(item => item === old ? replacement : item) :
                before.installed.filter(item => item !== old);
            await this.commit({ ...before, installed }, signal);
        });
    }

    setEnabled(id: string, enabled: boolean) { return this.change(id, item => ({ ...item, enabled })); }
    setAutoUpdate(id: string, autoUpdate: boolean) { return this.change(id, item => ({ ...item, autoUpdate })); }
    uninstall(id: string) { return this.change(id, () => undefined); }

    rollback(id: string) {
        return this.change(id, item => {
            if (!item.previous) throw new RegistryError('conflict');
            return { ...item, current: item.previous, previous: undefined, autoUpdate: false };
        });
    }

    selectTheme(id: string | null) {
        return this.run(async signal => {
            if (id !== null && !activeTheme(this.data.installed, id)) throw new RegistryError('conflict');
            if (this.data.themeId !== (id ?? undefined)) {
                await this.commit({ ...this.data, themeId: id ?? undefined }, signal);
            }
            this.options.themeMigration?.finish();
        });
    }
}
