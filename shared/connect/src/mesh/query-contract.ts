import { isDigest } from '@keewebx/crypto';
import { isMeshFillOrigin, values, type MeshFillValues } from './protocol';

// An opt-in application protocol, independent of connect.fill.v2 and the old delegated query route.
export const queryProtocol = 'connect.lookup.v1' as const;
export const maxMatches = 32;
export type QueryErrorCode = 'unsupported' | 'forbidden' | 'invalid' | 'stale' | 'cancelled' | 'busy' | 'unavailable';

export class QueryError extends Error {
    constructor(readonly code: QueryErrorCode) {
        super('Connect query ' + code);
        this.name = 'QueryError';
    }
}

export function requireQuery(condition: unknown, code: QueryErrorCode = 'invalid'): asserts condition {
    if (!condition) throw new QueryError(code);
}

/** Only use capabilities from the authenticated peer. The version includes both operations. */
export function negotiateQuery(protocols: unknown): typeof queryProtocol {
    requireQuery(Array.isArray(protocols) && protocols.length <= 16 &&
        protocols.every(v => typeof v === 'string' && v.length <= 64) &&
        protocols.includes(queryProtocol), 'unsupported');
    return queryProtocol;
}

/** One peer, browser admission and document generation per binding. Never infer consent from pairing. */
export interface QueryBinding {
    readonly origin: string;
    readonly signal: AbortSignal;
    current(): boolean;
    allowsMetadata(): boolean;
}

export function checkBinding(binding: QueryBinding, origin: string) {
    requireQuery(!binding.signal.aborted, 'cancelled');
    requireQuery(isMeshFillOrigin(origin) && binding.origin === origin &&
        binding.current() === true && binding.allowsMetadata() === true, 'forbidden');
}

export interface MatchMetadata {
    readonly vaultRef: string;
    readonly entryRef: string;
    readonly versionRef: string;
    readonly title: string;
    readonly username: string;
    readonly vaultName: string;
}

export interface WireMatch extends MatchMetadata {
    readonly matchToken: string;
}

interface Envelope {
    readonly protocol: typeof queryProtocol;
    readonly queryId: string;
    readonly origin: string;
}

export interface QueryRequest extends Envelope {
    readonly kind: 'query';
}

export interface QueryMatches extends Envelope {
    readonly kind: 'matches';
    readonly matches: readonly WireMatch[];
}

export interface SelectRequest extends Envelope {
    readonly kind: 'select';
    readonly requestId: string;
    readonly matchToken: string;
}

export type FillResult = Envelope & { readonly requestId: string } & (
    { readonly kind: 'denied' } | { readonly kind: 'result'; readonly fields: MeshFillValues }
);

export type QueryMessage = QueryRequest | QueryMatches | SelectRequest | FillResult;

function exact(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
    requireQuery(value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
        Reflect.ownKeys(value).length === keys.length &&
        keys.every(key => {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            return descriptor?.enumerable === true && 'value' in descriptor;
        }));
}

function label(value: unknown, limit: number): value is string {
    return typeof value === 'string' && value.length <= limit &&
        !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value);
}

const metadataKeys = ['vaultRef', 'entryRef', 'versionRef', 'title', 'username', 'vaultName'];

export function readMetadata(value: unknown): MatchMetadata {
    exact(value, metadataKeys);
    const { vaultRef, entryRef, versionRef, title, username, vaultName } = value;
    requireQuery(isDigest(vaultRef) && isDigest(entryRef) && isDigest(versionRef) &&
        label(title, 512) && label(username, 2048) && label(vaultName, 512));
    return Object.freeze({ vaultRef, entryRef, versionRef, title, username, vaultName });
}

function readMatches(input: unknown): readonly WireMatch[] {
    requireQuery(Array.isArray(input) && input.length <= maxMatches && Reflect.ownKeys(input).length === input.length + 1);
    const tokens = new Set<string>();
    const matches: WireMatch[] = [];
    for (let i = 0; i < input.length; i++) {
        const item: unknown = Object.getOwnPropertyDescriptor(input, i)?.value;
        exact(item, [...metadataKeys, 'matchToken']);
        const { matchToken, ...metadata } = item;
        requireQuery(isDigest(matchToken) && !tokens.has(matchToken));
        tokens.add(matchToken);
        matches.push(Object.freeze({ ...readMetadata(metadata), matchToken }));
    }
    return Object.freeze(matches);
}

/** Parse a decoded confidential body. Never accept an approval assertion from the requesting peer. */
export function readQueryMessage(input: unknown): QueryMessage {
    requireQuery(input !== null && typeof input === 'object');
    const kind: unknown = Object.getOwnPropertyDescriptor(input, 'kind')?.value;
    const keys = ['protocol', 'kind', 'queryId', 'origin'];
    switch (kind) {
        case 'query': break;
        case 'matches': keys.push('matches'); break;
        case 'select': keys.push('requestId', 'matchToken'); break;
        case 'denied': keys.push('requestId'); break;
        case 'result': keys.push('requestId', 'fields'); break;
        default: throw new QueryError('invalid');
    }
    exact(input, keys);
    const { queryId, origin } = input;
    requireQuery(input.protocol === queryProtocol, 'unsupported');
    requireQuery(isDigest(queryId) && isMeshFillOrigin(origin));
    const base = { protocol: queryProtocol, queryId, origin } as const;
    if (kind === 'query') return { ...base, kind };
    if (kind === 'matches') return { ...base, kind, matches: readMatches(input.matches) };
    const { requestId } = input;
    requireQuery(isDigest(requestId) && requestId !== queryId);
    if (kind === 'denied') return { ...base, kind, requestId };
    if (kind === 'select') {
        requireQuery(isDigest(input.matchToken));
        return { ...base, kind, requestId, matchToken: input.matchToken };
    }
    exact(input.fields, ['username', 'password']);
    const { username, password } = input.fields;
    requireQuery(typeof username === 'string' && typeof password === 'string');
    try { return { ...base, kind: 'result', requestId, fields: values({ username, password }) }; }
    catch { throw new QueryError('invalid'); }
}
