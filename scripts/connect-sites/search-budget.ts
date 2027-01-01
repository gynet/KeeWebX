import type { DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';

const lifetime = 60_000;

export type DirectoryState = 'pending' | 'verified' | 'silent' | 'failed';

/** Shared by all readiness checks, the account query and the final approval. */
export class SearchBudget {
    private readonly start = Date.now();
    private readonly end = performance.now() + lifetime;
    private readonly silent = new Set<string>();
    private retried = false;

    constructor(private readonly signal: AbortSignal) {}

    get remaining() {
        const elapsed = Date.now() - this.start;
        if (this.signal.aborted || elapsed < 0) return 0;
        return Math.max(0, Math.min(lifetime - elapsed, Math.ceil(this.end - performance.now())));
    }

    get silentMs() { return this.retried ? 8000 : 5000; }

    // A timeout alone can also mean that a responding peer lost its connection.
    // Discovery reports silence only when negotiation never began.
    readonly presence = {
        connection: () => 'unknown' as const,
        silent: (key: string) => { this.silent.add(key); }
    };

    takeRetry(view: DiscoverySnapshot, directory: DirectoryState) {
        // A signed directory can arrive while every separate lookup channel stays silent.
        // A failed or incomplete exchange must never be treated as a verified directory.
        if (directory !== 'silent' && directory !== 'verified') return false;
        if (this.retried || !this.remaining || view.checking || !view.sources.length ||
            !view.sources.every(s => s.status === 'timeout' && this.silent.has(s.provider.id))) return false;
        this.retried = true;
        return true;
    }
}
