import { isDigest } from '@keewebx/crypto';
import { browserScope, isConnectLoginSite } from '@keewebx/p2p/pairing';
import { isMeshFillOrigin, values, type MeshFillValues } from './protocol';

// An opt-in application protocol, independent of connect.fill.v2 and the old delegated query route.
export const queryProtocol = 'connect.lookup.v1' as const;
export const maxMatches = 32;
export type QueryErrorCode = 'unsupported' | 'forbidden' | 'invalid' | 'stale' | 'cancelled' | 'busy' | 'unavailable' | 'review';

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

/** A signed admission authorizes a lookup, never a wildcard in a query or selection. */
export function permitsLookupOrigin(scope: string, origin: string) {
    return scope === browserScope ? isConnectLoginSite(origin) : scope === origin && isMeshFillOrigin(origin);
}

export function checkBinding(binding: QueryBinding, origin: string) {
    requireQuery(!binding.signal.aborted, 'cancelled');
    requireQuery(isMeshFillOrigin(origin) && binding.origin === origin &&
        binding.current() === true && binding.allowsMetadata() === true, 'forbidden');
}

/** A provider may prove readiness before a site is disclosed. Its admission
 * must remain unchanged throughout lookup, selection and delivery. */
export function checkProviderBinding(binding: QueryBinding, scope: string, site?: string) {
    requireQuery(!binding.signal.aborted, 'cancelled');
    requireQuery((scope === browserScope || isMeshFillOrigin(scope)) && binding.origin === scope &&
        (site === undefined || permitsLookupOrigin(scope, site)) &&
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
    readonly versioned?: true;
}

/** One scoped witness for a complete site search, even if no logins remain. */
export interface VaultVersion {
    readonly vaultRef: string;
    readonly head: string | null;
    readonly ancestors: readonly string[];
    readonly complete: boolean;
    readonly superseded: boolean;
}

export interface QueryMatches extends Envelope {
    readonly kind: 'matches';
    readonly matches: readonly WireMatch[];
    readonly versions?: readonly VaultVersion[];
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

function list(value: unknown): unknown[] {
    requireQuery(Array.isArray(value) && value.length <= 32 && Reflect.ownKeys(value).length === value.length + 1);
    return Array.from({ length: value.length }, (_, i) => Object.getOwnPropertyDescriptor(value, i)?.value);
}

export function readVersions(value: unknown, matches: readonly MatchMetadata[]): readonly VaultVersion[] {
    const vaults = new Set<string>();
    const versions = list(value).map(item => {
        exact(item, ['vaultRef', 'head', 'ancestors', 'complete', 'superseded']);
        const { vaultRef, head, complete, superseded } = item;
        requireQuery(typeof superseded === 'boolean');
        requireQuery(isDigest(vaultRef) && !vaults.has(vaultRef) && typeof complete === 'boolean');
        vaults.add(vaultRef);
        const ancestors = list(item.ancestors);
        requireQuery(ancestors.every(isDigest) && new Set(ancestors).size === ancestors.length);
        requireQuery((head === null || isDigest(head)) && (head === null
            ? !superseded && !complete && !ancestors.length : !ancestors.includes(head)));
        return Object.freeze({ vaultRef, head, ancestors: Object.freeze(ancestors), complete, superseded });
    });
    const entries = new Set<string>();
    for (const row of matches) {
        const id = row.vaultRef + row.entryRef;
        requireQuery(vaults.has(row.vaultRef) && !entries.has(id));
        entries.add(id);
    }
    return Object.freeze(versions);
}

/** Parse a decoded confidential body. Never accept an approval assertion from the requesting peer. */
export function readQueryMessage(input: unknown): QueryMessage {
    requireQuery(input !== null && typeof input === 'object');
    const kind: unknown = Object.getOwnPropertyDescriptor(input, 'kind')?.value;
    const keys = ['protocol', 'kind', 'queryId', 'origin'];
    switch (kind) {
        case 'query':
            if (Object.prototype.hasOwnProperty.call(input, 'versioned')) keys.push('versioned');
            break;
        case 'matches':
            keys.push('matches');
            if (Object.prototype.hasOwnProperty.call(input, 'versions')) keys.push('versions');
            break;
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
    if (kind === 'query') {
        if (!Object.prototype.hasOwnProperty.call(input, 'versioned')) return { ...base, kind };
        requireQuery(input.versioned === true);
        return { ...base, kind, versioned: true };
    }
    if (kind === 'matches') {
        const matches = readMatches(input.matches);
        if (!Object.prototype.hasOwnProperty.call(input, 'versions')) return { ...base, kind, matches };
        return { ...base, kind, matches, versions: readVersions(input.versions, matches) };
    }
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
