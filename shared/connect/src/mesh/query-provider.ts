import { nonce } from '@keewebx/crypto';
import type { MeshFillApproval } from './approval-types';
import { values } from './protocol';
import { checkBinding, maxMatches, QueryError, queryProtocol, readMetadata, readQueryMessage, readVersions, requireQuery,
    type FillResult, type MatchMetadata, type QueryBinding, type QueryMatches, type QueryRequest,
    type SelectRequest, type VaultVersion } from './query-contract';

export type QueryApproval = MeshFillApproval;
export { maxMatches, nonce as newMatchRef };

export interface QueryCandidate {
    readonly metadata: MatchMetadata;
    /** Approve this exact entry and revision locally. Never accept approval from the browser. */
    approve(request: SelectRequest, signal: AbortSignal): Promise<QueryApproval | null>;
}

export interface QueryProviderAdapter extends QueryBinding {
    /** Live adapters re-read durable policy before disclosure and at transport dispatch. */
    verify?(): Promise<void>;
    versions?(request: QueryRequest): Promise<readonly VaultVersion[]>;
    /** Filter by live vault access and site before returning any metadata. */
    find(request: QueryRequest, signal: AbortSignal): Promise<readonly QueryCandidate[]>;
}

interface Pending {
    queryId: string;
    versions?: readonly VaultVersion[];
    choices: Map<string, { candidate: QueryCandidate; metadata: MatchMetadata }>;
}

/** One authenticated browser, origin and session. The host aborts the session on expiry or revocation. */
export class ConnectQueryProvider {
    readonly protocols = Object.freeze([queryProtocol]);
    private readonly origin: string;
    private pending?: Pending;
    private selected?: { approval: QueryApproval; queryId: string; version?: VaultVersion };
    private busy = false;

    constructor(private readonly adapter: QueryProviderAdapter) {
        this.origin = adapter.origin;
        adapter.signal.addEventListener('abort', () => {
            this.pending = undefined;
            this.selected = undefined;
        }, { once: true });
    }

    current(): boolean {
        try {
            checkBinding(this.adapter, this.origin);
            return !this.selected || this.selected.approval.current() === true;
        } catch { return false; }
    }

    async revalidate(): Promise<void> {
        checkBinding(this.adapter, this.origin);
        await this.adapter.verify?.();
        checkBinding(this.adapter, this.origin);
        // The same check runs before reading and at dispatch of both result and done.
        const selected = this.selected;
        if (selected?.version) await this.checkVersion(selected.queryId, selected.version);
        requireQuery(!selected || selected.approval.current() === true, 'stale');
    }

    async handle(input: unknown): Promise<QueryMatches | FillResult> {
        requireQuery(!this.busy, 'busy');
        this.busy = true;
        const pending = this.pending;
        // Consume the entire previous choice set before awaiting approval, including on denial.
        this.pending = undefined;
        this.selected = undefined;
        try {
            const request = readQueryMessage(input);
            requireQuery(request.kind === 'query' || request.kind === 'select');
            requireQuery(request.origin === this.origin, 'forbidden');
            await this.revalidate();
            if (request.kind === 'query') {
                const candidates = await this.adapter.find(Object.freeze(request), this.adapter.signal);
                const versions = request.versioned && this.adapter.versions
                    ? await this.adapter.versions(request) : undefined;
                await this.revalidate();
                return this.matches(request, candidates, versions);
            }
            requireQuery(pending && pending.queryId === request.queryId, 'stale');
            const choice = pending.choices.get(request.matchToken);
            requireQuery(choice, 'stale');
            const version = pending.versions?.find(v => v.vaultRef === choice.metadata.vaultRef);
            requireQuery(!pending.versions || version, 'stale');
            if (version) await this.checkVersion(request.queryId, version);
            const approval = await choice.candidate.approve(Object.freeze(request), this.adapter.signal);
            if (approval) {
                checkBinding(this.adapter, this.origin);
                this.selected = { approval, queryId: request.queryId, version };
            }
            await this.revalidate();
            const { protocol, queryId, origin, requestId } = request;
            const base = { protocol, queryId, origin, requestId };
            if (approval === null) return { ...base, kind: 'denied' };
            requireQuery(this.current(), 'stale');
            const fields = values(approval.read());
            requireQuery(approval.current() === true && fields.username === choice.metadata.username, 'stale');
            checkBinding(this.adapter, this.origin);
            return { ...base, kind: 'result', fields };
        } catch (error) {
            this.selected = undefined;
            if (this.adapter.signal.aborted) throw new QueryError('cancelled');
            throw error instanceof QueryError ? error : new QueryError('unavailable');
        } finally { this.busy = false; }
    }

    // A newly admitted child can make the opened file obsolete without an edit to that file.
    private async checkVersion(queryId: string, pinned: VaultVersion) {
        requireQuery(!pinned.superseded && this.adapter.versions, 'stale');
        const versions = await this.adapter.versions({ protocol: queryProtocol, kind: 'query',
            queryId, origin: this.origin, versioned: true });
        const [live, duplicate] = versions.filter(v => v.vaultRef === pinned.vaultRef);
        requireQuery(live && !duplicate && live.superseded === false && live.head === pinned.head &&
            live.complete === pinned.complete && live.ancestors.length === pinned.ancestors.length &&
            pinned.ancestors.every(id => live.ancestors.includes(id)), 'stale');
        checkBinding(this.adapter, this.origin);
    }

    private matches(request: QueryRequest, candidates: readonly QueryCandidate[], evidence?: readonly VaultVersion[]): QueryMatches {
        requireQuery(Array.isArray(candidates) && candidates.length <= maxMatches);
        const choices: Pending['choices'] = new Map();
        const matches = candidates.map(candidate => {
            const metadata = readMetadata(candidate.metadata);
            const matchToken = nonce();
            choices.set(matchToken, { candidate, metadata });
            return { ...metadata, matchToken };
        });
        const versions = evidence && readVersions(evidence, matches);
        checkBinding(this.adapter, this.origin);
        this.pending = { queryId: request.queryId, choices, versions };
        const { origin, protocol, queryId } = request;
        return { origin, protocol, queryId, kind: 'matches', matches, ...(versions && { versions }) };
    }
}
