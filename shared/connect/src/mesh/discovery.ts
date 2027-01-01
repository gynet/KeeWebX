import { nonce } from '@keewebx/crypto';
import { aggregateMatches } from './aggregation';
import { VersionIndex } from './versions';
import { rankAccounts, type AccountMatch, type Quality } from './routing';
import { withLookupClient, type LookupClientOptions, type EntryMatch } from './lookup-client';
import { checkedLink } from './pair';
import { PairedDirectory } from './paired-directory';
import { permitsLookupOrigin, QueryError, requireQuery } from './query-contract';

export type { VersionStatus } from './versions';
export type { AccountMatch, Quality } from './routing';
export { PairedDirectory };

type Provider = EntryMatch['provider'];
type Outcome = 'filled' | 'denied';
type Connection = 'online' | 'offline' | 'unknown' | 'cooldown';

export interface DiscoverySource {
    readonly provider: Provider;
    /** Negotiation has started. This hint cannot authorize a query or establish identity. */
    readonly responding?: true;
    /** Signed lookup-ready on this exact channel, never a directory or ICE hint. */
    readonly online?: true;
    /** Observed on this lookup channel. Scheduling hints never populate this field. */
    readonly path?: 'direct' | 'relay';
    readonly status: 'pending' | 'ready' | 'timeout' | 'unavailable' | 'skipped' | 'unconfirmed';
    readonly matches: readonly EntryMatch[];
}

export interface DiscoverySnapshot {
    readonly checking: boolean;
    readonly sources: readonly DiscoverySource[];
    readonly accounts: readonly AccountMatch[];
}

export interface DiscoveryOptions extends Omit<LookupClientOptions, 'provider'> {
    /** Last authenticated directory saved with this pairing, never keys from a form. */
    readonly providers: readonly string[] | PairedDirectory;
    /** Recent verified presence is a scheduling hint. A signed ready frame is still required. */
    readonly presence?: { connection(key: string): Connection; quality?(key: string): Quality;
        silent?(key: string): void };
    /** Short discovery window for silent peers. Never cut off negotiation or a signed reply. */
    readonly silentMs?: number;
    /** Entire lifetime of this set of choices, including any selected request. */
    readonly lifetimeMs?: number;
    onChange(snapshot: DiscoverySnapshot): void;
}

const empty: DiscoverySnapshot = Object.freeze({
    checking: false, sources: Object.freeze([]), accounts: Object.freeze([])
});
const parallelism = 4;
// Readiness does not touch vaults. Allow a typical five-device list to
// start in one wave, while keeping negotiation bounded on larger networks.
const readinessParallelism = 8;

// Timers may be suspended while a browser is asleep.
function timeLeft(ms: number) {
    const start = Date.now(), end = performance.now() + ms;
    return () => {
        const now = Date.now();
        return now < start ? 0 : Math.max(0, Math.min(start + ms - now, end - performance.now()));
    };
}

class Source {
    readonly stop = new AbortController();
    readonly provider: Provider;
    status: DiscoverySource['status'] = 'pending';
    path?: DiscoverySource['path'];
    matches: readonly EntryMatch[] = emptyMatches;
    job?: Promise<Outcome | undefined>;
    select?: (row: EntryMatch) => void;
    begin?: () => void;
    timer?: ReturnType<typeof setTimeout>;
    silence?: ReturnType<typeof setTimeout>;
    responding = false;
    authenticated = false;

    constructor(id: string, owner: boolean) {
        this.provider = Object.freeze({ id, name: (owner ? 'Network owner' : 'Member') + ' · ' + id.slice(-10) });
    }

    retire(status: 'timeout' | 'unavailable' | 'skipped' | 'unconfirmed') {
        clearTimeout(this.timer);
        clearTimeout(this.silence);
        this.status = status;
        this.authenticated = false;
        this.begin = undefined;
        this.path = undefined;
        this.select = undefined;
        this.matches = emptyMatches;
        this.stop.abort();
    }

    view(preparing: boolean): DiscoverySource {
        return Object.freeze({ provider: this.provider, status: this.status, matches: this.matches,
            ...(preparing && this.responding && this.status === 'pending' && !this.authenticated ?
                { responding: true as const } : {}),
            ...(this.authenticated || this.status === 'ready' ? { online: true as const } : {}),
            ...(this.path && { path: this.path }) });
    }
}

const emptyMatches: readonly EntryMatch[] = Object.freeze([]);

class Round {
    readonly queryId = nonce();
    readonly versions = new VersionIndex();
    readonly paths = new Map<string, Quality>();
    view?: DiscoverySnapshot;
    readonly directory = new AbortController();
    readonly sources = new Map<string, Source>();
    readonly lifetimeLeft: () => number;
    scanLeft: () => number;
    readonly done: Promise<void>;
    settle!: () => void;
    timer?: ReturnType<typeof setTimeout>;
    scanTimer?: ReturnType<typeof setTimeout>;
    selected?: Source;
    checkingDirectory = true;
    preparing = false;

    constructor(lifetime: number, scan: number) {
        this.lifetimeLeft = timeLeft(lifetime);
        this.scanLeft = timeLeft(scan);
        this.done = new Promise(resolve => { this.settle = resolve; });
    }

    get checking() {
        return this.checkingDirectory || [...this.sources.values()].some(s => s.status === 'pending' && !s.begin);
    }

    finishScan() {
        clearTimeout(this.scanTimer);
        this.checkingDirectory = false;
        this.directory.abort();
        this.settle();
    }

    close() {
        clearTimeout(this.timer);
        this.finishScan();
        for (const s of this.sources.values()) s.retire('unavailable');
        this.sources.clear();
    }
}

/** One trusted picker, one document and one pairing. No background polling or implicit fills. */
export class ConnectDiscovery {
    readonly #host: Omit<DiscoveryOptions, 'providers'>;
    private readonly timeout: number;
    private readonly lifetime: number;
    readonly #directory: PairedDirectory;
    #focus?: string;
    #round?: Round;
    private closed = false;

    constructor(options: DiscoveryOptions) {
        const link = checkedLink(options.profile.link);
        requireQuery(permitsLookupOrigin(link.origin, options.origin), 'forbidden');
        requireQuery(options.providers instanceof PairedDirectory || Array.isArray(options.providers));
        this.#directory = options.providers instanceof PairedDirectory ? options.providers :
            new PairedDirectory(options, options.profile, options.providers);
        this.#directory.check(options.profile);
        // Allow ICE, a short-lived relay grant and a second negotiation inside the existing scan cap.
        this.timeout = options.timeoutMs ?? (options.network.requestRelay ? 20_000 : 8000);
        this.lifetime = options.lifetimeMs ?? 60_000;
        requireQuery(options.silentMs === undefined || (Number.isSafeInteger(options.silentMs) && options.silentMs > 0));
        requireQuery(Number.isSafeInteger(this.timeout) && this.timeout > 0 && this.timeout <= 30_000 &&
            Number.isSafeInteger(this.lifetime) && this.lifetime > 0 && this.lifetime <= 120_000);
        const { origin, signal, transport, network, presence, profile: { keys } } = options;
        this.#host = {
            origin, signal, network, transport, presence, reminders: options.reminders, silentMs: options.silentMs, profile: { keys, link },
            current: () => options.origin === origin && options.current() === true,
            deliver: (fields, active) => options.deliver(fields, active),
            onChange: view => options.onChange(view)
        };
        options.signal.addEventListener('abort', this.close, { once: true });
    }

    get snapshot(): DiscoverySnapshot {
        const round = this.#round;
        if (!round || !this.active(round) || round.selected) return empty;
        if (round.view) return round.view;
        const sources = Object.freeze(Array.from(round.sources.values(), s => s.view(round.preparing)));
        const checking = round.checking;
        const eligible = round.versions.resolve(aggregateMatches(sources), checking);
        const accounts = rankAccounts(eligible, round.paths);
        round.view = Object.freeze({ checking, sources, accounts });
        return round.view;
    }

    private current() {
        try {
            return !this.closed && !this.#host.signal.aborted &&
                (!this.#focus || this.#directory.keys.includes(this.#focus)) && this.#host.current();
        }
        catch { return false; }
    }

    private active(round: Round) {
        if (this.#round !== round) return false;
        if (round.lifetimeLeft() && this.current()) return true;
        this.discard(round);
        return false;
    }

    private discard(round: Round) {
        if (this.#round !== round) return;
        this.#round = undefined;
        round.close();
        this.notify(empty);
    }

    private notify(view: DiscoverySnapshot) {
        try { this.#host.onChange(view); }
        catch { this.close(); } // A broken picker must not keep usable choices.
    }

    readonly close = () => {
        this.closed = true;
        this.#host.signal.removeEventListener('abort', this.close);
        if (this.#round) this.discard(this.#round);
    };

    /** Resolves when the bounded scan settles. Successful channels remain live for a choice. */
    async refresh() {
        return this.scan(false).done;
    }

    /** Establish reachability without querying a site. The page owns directory
     * updates in this mode. No account data crosses the wire before searchOnline. */
    prepare() {
        const round = this.#round;
        if (round?.preparing && this.active(round)) {
            // Retry only failed checks. A working connection must not disappear
            // while the user is trying to reach an additional device.
            for (const [key, source] of round.sources) {
                if (source.stop.signal.aborted) round.sources.delete(key);
            }
            round.scanLeft = timeLeft(Math.min(round.lifetimeLeft(), 30_000, 2 * this.timeout));
            this.reconcile(round);
            return;
        }
        this.scan(true);
    }

    /** Narrow a reminder to an existing candidate, keeping its active handshake.
     * Only a fresh picker search may broaden the set of providers again. */
    focusOn(key: string) {
        const round = this.#round;
        requireQuery(round && round.preparing && this.active(round), 'stale');
        requireQuery(!this.#focus && round.sources.has(key) && this.#directory.keys.includes(key), 'forbidden');
        this.#focus = key;
        this.reconcile(round);
    }

    directoryChanged() {
        const round = this.#round;
        if (!round || !this.active(round)) return;
        if (round.preparing) return this.reconcile(round);
        // Never extend an in-flight user request to a newly added device.
        if ([...round.sources.keys()].some(id => !this.#directory.keys.includes(id))) return this.discard(round);
    }

    /** Take the set of live signed channels now. No late device can join the query. */
    searchOnline() {
        const round = this.#round;
        requireQuery(round && round.preparing && this.active(round), 'stale');
        const online = [...round.sources.values()].filter(s => s.begin);
        requireQuery(online.length, 'unavailable');
        round.preparing = false;
        clearTimeout(round.scanTimer);
        // Idle time watching readiness is not part of the account query.
        // Keep the original absolute lifetime and the form's own deadline.
        round.scanLeft = timeLeft(Math.min(this.timeout, round.lifetimeLeft()));
        for (const source of round.sources.values()) {
            if (source.status === 'pending' && !source.begin) source.retire('unconfirmed');
        }
        for (const source of online) {
            const begin = source.begin!;
            source.begin = undefined;
            source.timer = setTimeout(() => {
                if (source.status !== 'pending') return;
                source.retire('timeout');
                this.advance(round);
            }, this.timeout);
            begin();
        }
        this.advance(round);
    }

    private scan(preparing: boolean) {
        if (!this.current()) {
            this.close();
            throw new QueryError('cancelled');
        }
        requireQuery(!this.#round?.selected, 'busy');
        requireQuery(!this.#focus, 'stale');
        const width = preparing ? readinessParallelism : parallelism;
        const scan = Math.min(this.lifetime, 30_000, this.timeout * Math.max(2, 1 + Math.ceil(this.#directory.keys.length / width)));
        const previous = this.#round;
        const round = this.#round = new Round(this.lifetime, scan);
        round.preparing = preparing;
        round.checkingDirectory = !preparing;
        previous?.close();
        round.timer = setTimeout(() => this.discard(round), this.lifetime);
        if (!preparing) round.scanTimer = setTimeout(() => this.endScan(round), scan);
        // Never wait for the owner before contacting previously registered members.
        if (!preparing) void this.updateDirectory(round);
        this.reconcile(round);
        return round;
    }

    private async updateDirectory(round: Round) {
        const timer = setTimeout(() => round.directory.abort(), this.timeout);
        const silence = this.#host.silentMs && setTimeout(() => {
            if (!this.#directory.responding && round.checkingDirectory) round.directory.abort();
        }, this.#host.silentMs);
        try {
            await this.#directory.refresh(round.directory.signal);
        } catch { /* Offline owner. Keep only the previously authenticated keys. */ }
        finally {
            clearTimeout(timer);
            clearTimeout(silence);
            if (this.active(round) && round.checkingDirectory) {
                round.checkingDirectory = false;
                this.reconcile(round);
            }
        }
    }

    private reconcile(round: Round) {
        const keys = this.#focus ? [this.#focus] : this.#directory.keys;
        for (const [id, source] of round.sources) {
            if (!keys.includes(id)) {
                round.sources.delete(id);
                source.retire('unavailable');
            }
        }
        const { profile, presence } = this.#host;
        for (const id of keys) {
            if (round.sources.has(id)) continue;
            const source = new Source(id, id === profile.link.ownerKey);
            const status = presence?.connection(id);
            if (status === 'offline') source.retire('unavailable');
            if (status === 'cooldown') source.retire('skipped');
            round.sources.set(id, source);
        }
        this.advance(round);
    }

    /** Stop pending lookups and rank only signed answers in the new snapshot.
     * Choices from the previous snapshot are invalidated. */
    reviewAvailable(view: DiscoverySnapshot) {
        const round = this.#round;
        if (!round || this.snapshot !== view || !view.checking || !view.accounts.length || round.selected) return;
        this.endScan(round, 'unavailable');
    }

    private endScan(round: Round, status: 'timeout' | 'unavailable' = 'timeout') {
        if (!this.active(round) || round.selected) return;
        round.view = undefined;
        for (const source of round.sources.values()) {
            if (source.status === 'pending') source.retire(status);
        }
        round.finishScan();
        this.notify(this.snapshot);
    }

    private advance(round: Round) {
        if (!this.active(round) || round.selected) return;
        round.view = undefined;
        if (!round.scanLeft() && round.checking) return this.endScan(round);
        const pending = [...round.sources.values()].filter(s => s.status === 'pending' && !s.begin);
        const waiting = pending.filter(s => !s.job);
        if (waiting.length) {
            const online = (s: Source) => Number(this.#host.presence?.connection(s.provider.id) === 'online');
            waiting.sort((a, b) => online(b) - online(a));
            const width = round.preparing ? readinessParallelism : parallelism;
            const slots = width - (pending.length - waiting.length);
            // Leave time for later batches even if the first members never answer.
            const share = round.scanLeft() / Math.ceil(pending.length / width);
            for (const s of waiting.slice(0, slots)) this.start(round, s, Math.min(this.timeout, share));
        }
        if (!round.checking && !round.preparing) round.finishScan();
        this.notify(this.snapshot);
    }

    private start(round: Round, s: Source, timeout: number) {
        const host = this.#host;
        const remaining = timeLeft(timeout);
        const current = () => !s.stop.signal.aborted && this.active(round) &&
            (s.status === 'ready' || (s.authenticated ? round.preparing || round.scanLeft() > 0 :
                remaining() > 0 && round.scanLeft() > 0));
        const timeoutSource = () => {
            if (s.status !== 'pending' || !this.active(round)) return;
            if (!s.responding) host.presence?.silent?.(s.provider.id);
            s.retire('timeout');
            this.advance(round);
        };
        s.timer = setTimeout(timeoutSource, timeout);
        if (host.silentMs && host.silentMs < timeout) s.silence = setTimeout(timeoutSource, host.silentMs);
        s.job = withLookupClient<Outcome | undefined>({
            ...host, provider: s.provider, current, signal: s.stop.signal, timeoutMs: this.lifetime,
            responding: () => {
                if (s.responding || s.status !== 'pending' || s.authenticated || !current()) return;
                s.responding = true;
                clearTimeout(s.silence);
                if (round.preparing) {
                    round.view = undefined;
                    this.notify(this.snapshot);
                }
            }
        }, async (client, signal, path) => {
            // The SDK invokes this only after the pinned provider signs its lookup capability.
            if (round.preparing) {
                requireQuery(current() && !signal.aborted, 'stale');
                s.authenticated = true;
                clearTimeout(s.timer);
                clearTimeout(s.silence);
                s.path = path;
                await new Promise<void>(resolve => {
                    s.begin = resolve;
                    signal.addEventListener('abort', () => resolve(), { once: true });
                    this.advance(round);
                });
                requireQuery(!round.preparing && current() && !signal.aborted, 'stale');
            }
            const { matches, versions } = await client.queryVersions(host.origin, round.queryId);
            requireQuery(current() && !signal.aborted, 'stale');
            round.versions.record(s.provider.id, versions, matches);
            s.path = path;
            round.paths.set(s.provider.id, path ?? host.presence?.quality?.(s.provider.id) ?? 'unknown');
            clearTimeout(s.timer);
            clearTimeout(s.silence);
            s.status = 'ready';
            s.matches = matches;
            // Even an empty result describes a live provider. Remove it on disconnect.
            const choice = await new Promise<EntryMatch | undefined>(resolve => {
                if (matches.length) s.select = resolve;
                signal.addEventListener('abort', () => resolve(undefined), { once: true });
                this.advance(round);
            });
            if (choice && current() && !signal.aborted) return client.requestFill(choice);
        });
        // Loss of a live session invalidates every row it issued, including after the scan.
        void s.job.catch(() => {
            if (s.stop.signal.aborted || round.selected) return;
            s.retire(s.status === 'pending' && !remaining() ? 'timeout' : 'unavailable');
            this.advance(round);
        });
    }

    /** Explicit version review requires a specific row from the same live view. */
    async requestAccount(account: AccountMatch, source?: EntryMatch): Promise<Outcome> {
        const view = this.snapshot;
        requireQuery(view.accounts.includes(account), 'stale');
        requireQuery(!view.checking, 'busy');
        const row = source ?? account.recommended;
        requireQuery(row, 'review');
        requireQuery(account.sources.includes(row), 'stale');
        return this.requestFill(row, account);
    }

    /** An ambiguous version requires the exact account reviewed in the current picker view. */
    async requestFill(row: EntryMatch, reviewed?: AccountMatch): Promise<Outcome> {
        const round = this.#round;
        requireQuery(round && this.active(round) && !round.selected, 'stale');
        const source = [...round.sources.values()].find(s => s.matches.includes(row));
        requireQuery(source?.select, 'stale');
        requireQuery(!round.checking, 'busy');
        const account = this.snapshot.accounts.find(a => a.sources.includes(row));
        requireQuery(account, 'stale');
        requireQuery(reviewed ? reviewed === account : account.status === 'current', 'review');
        round.selected = source;
        round.finishScan();
        for (const s of round.sources.values()) if (s !== source) s.retire('unavailable');
        source.select(row);
        this.notify(empty);
        try {
            const outcome = await source.job;
            requireQuery(outcome, 'cancelled');
            return outcome;
        } finally { this.discard(round); }
    }
}
