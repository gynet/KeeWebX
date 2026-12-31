import { isDigest, nonce } from '@keewebx/crypto';
import type { MeshFillValues } from './protocol';
import { checkBinding, negotiateQuery, QueryError, queryProtocol, readQueryMessage, requireQuery,
    type MatchMetadata, type QueryBinding, type QueryRequest, type SelectRequest } from './query-contract';

export { negotiateQuery, QueryError, queryProtocol, readQueryMessage, type QueryErrorCode, type MatchMetadata,
    type QueryRequest, type QueryMatches, type SelectRequest, type FillResult, type QueryMessage, type VaultVersion } from './query-contract';

export interface QueryClientAdapter extends QueryBinding {
    /** Verified during setup. Do not ask a frame or form page for a peer, name or capability. */
    readonly provider: { readonly id: string; readonly name: string };
    readonly protocols: readonly string[];
    /** Bound to this peer's confidential session. Return only verified, final responses. */
    exchange(request: QueryRequest | SelectRequest, signal: AbortSignal): Promise<unknown>;
    /** Check the destination again before writing. The UI never receives a credential result. */
    deliver(fields: MeshFillValues, signal: AbortSignal): Promise<void>;
}

export interface EntryMatch extends MatchMetadata {
    readonly provider: QueryClientAdapter['provider'];
}

/** One instance per authenticated peer. A newer query invalidates all previous choices. */
export class ConnectQueryClient {
    private readonly provider: EntryMatch['provider'];
    private readonly origin: string;
    private choices = new WeakMap<EntryMatch, { queryId: string; token: string }>();
    private busy = false;

    constructor(private readonly adapter: QueryClientAdapter) {
        this.origin = adapter.origin;
        const { id, name } = adapter.provider;
        this.provider = Object.freeze({ id, name });
    }

    private async exchange(request: QueryRequest | SelectRequest) {
        const { adapter } = this;
        negotiateQuery(adapter.protocols);
        checkBinding(adapter, request.origin);
        const result = await adapter.exchange(Object.freeze(request), adapter.signal);
        const response = readQueryMessage(result);
        requireQuery(response.queryId === request.queryId && response.origin === request.origin);
        return response;
    }

    async query(origin: string, queryId = nonce()): Promise<readonly EntryMatch[]> {
        return (await this.scan(origin, queryId, false)).matches;
    }

    /** Discovery shares a fresh ID across providers and requests scoped version evidence. */
    queryVersions(origin: string, queryId: string) {
        return this.scan(origin, queryId, true);
    }

    private async scan(origin: string, queryId: string, versioned: boolean) {
        requireQuery(!this.busy, 'busy');
        this.busy = true;
        this.choices = new WeakMap();
        try {
            requireQuery(origin === this.origin, 'forbidden');
            requireQuery(isDigest(queryId));
            const response = await this.exchange({ protocol: queryProtocol, kind: 'query', queryId, origin,
                ...(versioned && { versioned: true as const }) });
            checkBinding(this.adapter, origin);
            requireQuery(response.kind === 'matches' && (versioned || !response.versions));
            const matches = Object.freeze(response.matches.map(({ matchToken, ...metadata }) => {
                const match = Object.freeze({ ...metadata, provider: this.provider });
                this.choices.set(match, { queryId, token: matchToken });
                return match;
            }));
            return { matches, versions: response.versions };
        } catch (error) {
            throw this.failure(error);
        } finally { this.busy = false; }
    }

    async requestFill(match: EntryMatch): Promise<'filled' | 'denied'> {
        requireQuery(!this.busy, 'busy');
        const choice = this.choices.get(match);
        requireQuery(choice, 'stale');
        this.choices = new WeakMap();
        this.busy = true;
        try {
            const requestId = nonce();
            const reply = await this.exchange({ protocol: queryProtocol, kind: 'select', queryId: choice.queryId,
                origin: this.origin, requestId, matchToken: choice.token });
            checkBinding(this.adapter, this.origin);
            requireQuery((reply.kind === 'denied' || reply.kind === 'result') && reply.requestId === requestId);
            if (reply.kind === 'denied') return 'denied';
            requireQuery(reply.fields.username === match.username);
            await this.adapter.deliver(reply.fields, this.adapter.signal);
            return 'filled';
        } catch (error) {
            throw this.failure(error);
        } finally { this.busy = false; }
    }

    private failure(error: unknown) {
        if (this.adapter.signal.aborted) return new QueryError('cancelled');
        return error instanceof QueryError ? error : new QueryError('unavailable');
    }
}
