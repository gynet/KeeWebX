import type { Kdbx, KdbxEntry } from 'kdbxweb';
import type { MatchMetadata, QueryRequest, SelectRequest } from '@keewebx/connect-sdk/mesh/query';
import { newMatchRef, type QueryCandidate, type ReminderProvider } from '@keewebx/connect-sdk/mesh/query-provider';
import { AppFillApproval } from './approval';
import { liveLogin, matchingLogins, Selection, type Candidate } from './kdbx';
import { serveAppLookup, type LookupContext, type LookupHost } from './lookup';

interface Vault {
    readonly db: Kdbx;
}

export interface LookupReview {
    readonly clientKey: string;
    readonly origin: string;
    readonly username: string;
    readonly title: string;
    readonly vaultName: string;
}

export interface LookupOptions<File extends Vault> {
    ready?(signal: AbortSignal, current: () => boolean): void;
    readonly reminders?: ReminderProvider;
    name(file: File): string;
    confirm(review: LookupReview, signal: AbortSignal): Promise<boolean>;
}

function safeLabel(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 512 &&
        !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\{REF:/i.test(value);
}

/** Everything except metadata stays in the unlocked App. Each row owns an independent
 * selection, even for two identical usernames with the same title. */
class KdbxMatch implements QueryCandidate {
    readonly metadata: MatchMetadata;
    // Keep vault handles and revision pins out of object spreads and serialization.
    readonly #entry: KdbxEntry;
    readonly #selection: Selection;
    readonly #source: BoundSource;
    #used = false;

    constructor(candidate: Candidate, metadata: MatchMetadata, source: BoundSource) {
        this.#source = source;
        this.#entry = candidate.entry;
        this.metadata = Object.freeze(metadata);
        this.#selection = new Selection(candidate, source.origin);
    }

    #selected() {
        const source = this.#source, entry = this.#entry;
        if (!source.current() || (entry.fields.get('Title') ?? '') !== this.metadata.title) return;
        const login = liveLogin(source.db, entry, source.origin);
        if (login && this.#selection.current(login)) return login;
    }

    /** Bind opaque replica references to this exact selection. Unproven rows stay distinct. */
    async forSession(context: LookupContext): Promise<QueryCandidate> {
        const refs = await context.references?.(this.#selection.pin.id);
        if (!refs) return this;
        const { vaultRef, entryRef, versionRef } = refs;
        const metadata = Object.freeze({ ...this.metadata, vaultRef, entryRef, versionRef });
        return Object.freeze({ metadata, approve: this.approve.bind(this) });
    }

    async approve(request: SelectRequest, signal: AbortSignal) {
        const source = this.#source, selection = this.#selection;
        if (this.#used || signal.aborted || request.queryId !== source.queryId || request.origin !== source.origin) return null;
        this.#used = true;
        const { origin, clientKey } = source;
        const { username, title, vaultName } = this.metadata;
        const gate = new AppFillApproval({
            epoch: () => Number(!source.current()),
            permits: (peer, site) => peer === clientKey && site === origin && source.current(),
            select: site => site === origin && this.#selected() ? selection.pin : undefined,
            confirm: (_request, _pin, active) =>
                source.confirm(Object.freeze({ clientKey, origin, username, title, vaultName }), active),
            read: pin => {
                const login = this.#selected();
                if (!login || pin.revision !== selection.pin.revision) throw Error('Entry unavailable');
                return selection.read(login);
            }
        });
        return gate.decide({ origin, peerKey: clientKey, id: request.requestId }, signal);
    }
}

interface BoundSource extends Vault {
    readonly queryId: string;
    readonly origin: string;
    readonly clientKey: string;
    current(): boolean;
    confirm(review: LookupReview, signal: AbortSignal): Promise<boolean>;
}

/** Use unrelated random references unless the lease can prove a common snapshot. */
export function findKdbxMatches<File extends Vault>(file: File, request: QueryRequest, signal: AbortSignal,
    context: LookupContext, options: LookupOptions<File>): readonly KdbxMatch[] {
    signal.throwIfAborted();
    if (!context.current()) throw Error('Inactive lookup');
    const db = file.db;
    const vaultName = options.name(file);
    if (!safeLabel(vaultName)) return [];
    const source: BoundSource = {
        db, queryId: request.queryId, origin: request.origin, clientKey: context.clientKey,
        current: () => !signal.aborted && context.current() && file.db === db && options.name(file) === vaultName,
        confirm: (review, active) => options.confirm(review, active)
    };
    const vaultRef = newMatchRef();
    const rows: KdbxMatch[] = [];
    for (const candidate of matchingLogins(db, request.origin)) {
        if (!candidate) continue;
        const title = candidate.entry.fields.get('Title') ?? '';
        if (!safeLabel(title)) continue;
        if (rows.length >= context.remaining) throw Error('Too many matches');
        context.reserve?.();
        rows.push(new KdbxMatch(candidate, {
            vaultRef, entryRef: newMatchRef(), versionRef: newMatchRef(),
            title, username: candidate.account, vaultName
        }, source));
    }
    return rows;
}

export function serveKdbxLookup<File extends Vault>(host: LookupHost<File>, admission: string,
    signal: AbortSignal, options: LookupOptions<File>) {
    return serveAppLookup(host, admission, signal, async (file, request, active, context) => {
        const rows = findKdbxMatches(file, request, active, context, options);
        return Promise.all(rows.map(row => row.forSession(context)));
    }, options.reminders, options.ready);
}
