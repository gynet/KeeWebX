import { nonce } from '@keewebx/crypto';
import { aggregateMatches } from './aggregation';
import { VersionIndex } from './versions';
import { rankAccounts, type AccountMatch, type Quality } from './routing';
import { withLookupClient, type LookupClientOptions, type EntryMatch } from './lookup-client';
import { checkedLink } from './pair';
import { providerKeys, receiveDirectDirectory } from './query-channel';
import { QueryError, requireQuery } from './query-contract';

export type { VersionStatus } from './versions';
export type { AccountMatch, Quality } from './routing';

type Provider = EntryMatch['provider'];
type Outcome = 'filled' | 'denied';
type Connection = 'online' | 'offline' | 'unknown';

export interface DiscoverySource {
    readonly provider: Provider;
    /** Observed on this lookup channel. Scheduling hints never populate this field. */
    readonly path?: 'direct' | 'relay';
    readonly status: 'pending' | 'ready' | 'timeout' | 'unavailable';
    readonly matches: readonly EntryMatch[];
}

export interface DiscoverySnapshot {
    readonly checking: boolean;
    readonly sources: readonly DiscoverySource[];
    readonly accounts: readonly AccountMatch[];
}

export interface DiscoveryOptions extends Omit<LookupClientOptions, 'provider'> {
    /** Last authenticated directory saved with this pairing, never keys from a form. */
    readonly providers: readonly string[];
    /** Recent verified presence is a scheduling hint. A signed ready frame is still required. */
    readonly presence?: { connection(key: string): Connection; quality?(key: string): Quality };
    /** Entire lifetime of this set of choices, including any selected request. */
    readonly lifetimeMs?: number;
    onChange(snapshot: DiscoverySnapshot): void;
}

const empty: DiscoverySnapshot = Object.freeze({
    checking: false, sources: Object.freeze([]), accounts: Object.freeze([])
});
const parallelism = 4;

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
    timer?: ReturnType<typeof setTimeout>;

    constructor(id: string, owner: boolean) {
        this.provider = Object.freeze({ id, name: (owner ? 'Network owner' : 'Member') + ' · ' + id.slice(-10) });
    }

    retire(status: 'timeout' | 'unavailable') {
        clearTimeout(this.timer);
        this.status = status;
        this.path = undefined;
        this.select = undefined;
        this.matches = emptyMatches;
        this.stop.abort();
    }

    view(): DiscoverySource {
        return Object.freeze({ provider: this.provider, status: this.status, matches: this.matches,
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
    readonly scanLeft: () => number;
    readonly done: Promise<void>;
    settle!: () => void;
    timer?: ReturnType<typeof setTimeout>;
    scanTimer?: ReturnType<typeof setTimeout>;
    selected?: Source;
    checkingDirectory = true;

    constructor(lifetime: number, scan: number) {
        this.lifetimeLeft = timeLeft(lifetime);
        this.scanLeft = timeLeft(scan);
        this.done = new Promise(resolve => { this.settle = resolve; });
    }

    get checking() {
        return this.checkingDirectory || [...this.sources.values()].some(s => s.status === 'pending');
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
    #keys: readonly string[];
    #round?: Round;
    private closed = false;

    constructor(options: DiscoveryOptions) {
        const link = checkedLink(options.profile.link);
        requireQuery(link.origin === options.origin, 'forbidden');
        this.#keys = providerKeys(options.providers, link.clientKey);
        // Allow ICE, a short-lived relay grant and a second negotiation inside the existing scan cap.
        this.timeout = options.timeoutMs ?? (options.network.requestRelay ? 20_000 : 8000);
        this.lifetime = options.lifetimeMs ?? 60_000;
        requireQuery(Number.isSafeInteger(this.timeout) && this.timeout > 0 && this.timeout <= 30_000 &&
            Number.isSafeInteger(this.lifetime) && this.lifetime > 0 && this.lifetime <= 120_000);
        const { origin, signal, transport, network, presence, profile: { keys } } = options;
        this.#host = {
            origin, signal, network, transport, presence, profile: { keys, link },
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
        const sources = Object.freeze(Array.from(round.sources.values(), s => s.view()));
        const checking = round.checking;
        const eligible = round.versions.resolve(aggregateMatches(sources), [...round.sources.keys()], checking);
        const accounts = rankAccounts(eligible, round.paths);
        round.view = Object.freeze({ checking, sources, accounts });
        return round.view;
    }

    private current() {
        try { return !this.closed && !this.#host.signal.aborted && this.#host.current(); }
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
        if (!this.current()) {
            this.close();
            throw new QueryError('cancelled');
        }
        requireQuery(!this.#round?.selected, 'busy');
        const scan = Math.min(this.lifetime, 30_000, this.timeout * Math.max(2, 1 + Math.ceil(this.#keys.length / parallelism)));
        const previous = this.#round;
        const round = this.#round = new Round(this.lifetime, scan);
        previous?.close();
        round.timer = setTimeout(() => this.discard(round), this.lifetime);
        round.scanTimer = setTimeout(() => this.endScan(round), scan);
        // Never wait for the owner before contacting previously registered members.
        void this.updateDirectory(round);
        this.reconcile(round);
        return round.done;
    }

    private async updateDirectory(round: Round) {
        const { profile } = this.#host;
        const remaining = timeLeft(this.timeout);
        const timer = setTimeout(() => round.directory.abort(), this.timeout);
        try {
            const keys = await receiveDirectDirectory(this.#host, profile, round.directory.signal);
            if (this.active(round) && !round.directory.signal.aborted && remaining() && round.scanLeft()) this.#keys = keys;
        } catch { /* Offline owner. Keep only the previously authenticated keys. */ }
        finally {
            clearTimeout(timer);
            if (this.active(round) && round.checkingDirectory) {
                round.checkingDirectory = false;
                this.reconcile(round);
            }
        }
    }

    private reconcile(round: Round) {
        for (const [id, source] of round.sources) {
            if (!this.#keys.includes(id)) {
                round.sources.delete(id);
                source.retire('unavailable');
            }
        }
        const { profile, presence } = this.#host;
        for (const id of this.#keys) {
            if (round.sources.has(id)) continue;
            const source = new Source(id, id === profile.link.ownerKey);
            if (presence?.connection(id) === 'offline') source.retire('unavailable');
            round.sources.set(id, source);
        }
        this.advance(round);
    }

    private endScan(round: Round) {
        if (!this.active(round) || round.selected) return;
        round.view = undefined;
        for (const source of round.sources.values()) {
            if (source.status === 'pending') source.retire('timeout');
        }
        round.finishScan();
        this.notify(this.snapshot);
    }

    private advance(round: Round) {
        if (!this.active(round) || round.selected) return;
        round.view = undefined;
        if (!round.scanLeft() && round.checking) return this.endScan(round);
        const pending = [...round.sources.values()].filter(s => s.status === 'pending');
        const waiting = pending.filter(s => !s.job);
        if (waiting.length) {
            const online = (s: Source) => Number(this.#host.presence?.connection(s.provider.id) === 'online');
            waiting.sort((a, b) => online(b) - online(a));
            const slots = parallelism - (pending.length - waiting.length);
            // Leave time for later batches even if the first members never answer.
            const share = round.scanLeft() / Math.ceil(pending.length / parallelism);
            for (const s of waiting.slice(0, slots)) this.start(round, s, Math.min(this.timeout, share));
        }
        if (!round.checking) round.finishScan();
        this.notify(this.snapshot);
    }

    private start(round: Round, s: Source, timeout: number) {
        const host = this.#host;
        const remaining = timeLeft(timeout);
        const current = () => !s.stop.signal.aborted && this.active(round) &&
            (s.status === 'ready' || (remaining() > 0 && round.scanLeft() > 0));
        s.timer = setTimeout(() => {
            s.retire('timeout');
            this.advance(round);
        }, timeout);
        s.job = withLookupClient<Outcome | undefined>({
            ...host, provider: s.provider, current, signal: s.stop.signal, timeoutMs: this.lifetime
        }, async (client, signal, path) => {
            // The SDK invokes this only after the pinned provider signs its lookup capability.
            const { matches, versions } = await client.queryVersions(host.origin, round.queryId);
            requireQuery(current() && !signal.aborted, 'stale');
            round.versions.record(s.provider.id, versions, matches);
            s.path = path;
            round.paths.set(s.provider.id, path ?? host.presence?.quality?.(s.provider.id) ?? 'unknown');
            clearTimeout(s.timer);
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
