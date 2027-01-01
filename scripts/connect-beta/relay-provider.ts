import type { TurnGrant } from '../../shared/p2p/src/transport';

export interface RelayAccess {
    readonly state: 'idle' | 'pending' | 'ready' | 'limit' | 'missing' | 'error';
    request(signal: AbortSignal): Promise<TurnGrant>;
    close(): void;
}

export interface RelayProvider {
    readonly path: string;
    /** Fixed server URL supplied by the hosted provider for reusable grants. */
    readonly endpoint?: string;
    create(available: () => boolean, changed: () => void): RelayAccess;
}

// Only the hosted Beta build supplies a provider. Static copies have no grant endpoint.
export const relayProvider: RelayProvider | undefined = undefined;
