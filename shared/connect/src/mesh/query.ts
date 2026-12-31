import { isDigest, nonce } from '@keewebx/crypto';
import type { MeshFillValues } from './protocol';
import { checkBinding, negotiateQuery, QueryError, queryProtocol, readQueryMessage, requireQuery,
    type MatchMetadata, type QueryBinding, type QueryRequest, type SelectRequest } from './query-contract';

export { negotiateQuery, QueryError, queryProtocol, readQueryMessage, type QueryErrorCode, type MatchMetadata,
    type QueryRequest, type QueryMatches, type SelectRequest, type FillResult, type QueryMessage } from './query-contract';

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

    /** A trusted multi-provider picker shares one random id across its independent sessions. */
    async query(origin: string, queryId = nonce()): Promise<readonly EntryMatch[]> {
        requireQuery(!this.busy, 'busy');
        this.busy = true;
        this.choices = new WeakMap();
        try {
            requireQuery(origin === this.origin, 'forbidden');
            requireQuery(isDigest(queryId));
            const response = await this.exchange({ protocol: queryProtocol, kind: 'query', queryId, origin });
            checkBinding(this.adapter, origin);
            requireQuery(response.kind === 'matches');
            return Object.freeze(response.matches.map(({ matchToken, ...metadata }) => {
                const match = Object.freeze({ ...metadata, provider: this.provider });
                this.choices.set(match, { queryId, token: matchToken });
                return match;
            }));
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
