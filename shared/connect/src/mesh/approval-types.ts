import type { MeshFillValues } from './protocol';

export interface MeshFillRequest {
    readonly id: string;
    readonly origin: string;
    readonly peerKey: string;
}

export interface MeshFillApproval {
    /** Revalidate exactly this site, selected entry, revision and permission. */
    current(): boolean;
    read(): MeshFillValues;
}
