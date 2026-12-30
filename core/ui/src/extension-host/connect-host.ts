import type { Kdbx } from 'kdbxweb';
import type { ConnectNetwork, ConnectTransport } from './vault-sync';

interface ConnectPeer {
    readonly key: string;
    readonly name: string;
}

/** Trusted, bundled App adapter only. Never expose this object to the public
 * extension SDK, UI messages, Connect clients, or persisted settings. */
export interface ConnectVaultBinding {
    readonly role: 'owner' | 'member';
    readonly signal: AbortSignal;
    readonly network: ConnectNetwork;
    readonly transport: ConnectTransport;
    readonly identity: {
        readonly publicKey: string;
        sign(data: Uint8Array<ArrayBuffer>): Promise<string>;
    };
    readonly networkId: string;
    readonly ownerKey: string;
    readonly vaultId: string;
    readonly vaultOwnerKey: string;
    readonly rosterSignature: string;
    readonly members: readonly ConnectPeer[];
    readonly nodes: readonly ConnectPeer[];
    readonly membership: {
        readonly checkpoint: { readonly ownerKey: string; readonly vaultId: string };
        guard(peer: string): (action: 'read' | 'forward') => void;
    };
    current(): boolean;
    database(): Kdbx | undefined;
    directory(): {
        readonly network: {
            readonly phase: 'joined';
            readonly role: 'owner' | 'member';
            readonly networkId: string;
            readonly ownerKey: string;
            readonly revision: number;
        };
        readonly devices: readonly { readonly key: string }[];
    };
    verifyDirectory(): Promise<void>;
    /** Both endpoints require a deliberate choice for this origin and device pair. */
    authorizeMember(memberKey: string, nodeKey: string, origin: string, signal: AbortSignal): Promise<void>;
    acceptMembership(nodeKey: string, origin: string, signal: AbortSignal): Promise<void>;
    authorized(memberKey: string, nodeKey: string): boolean;
    getNodeSecret(key: string): string;
    getMemberSecret(key: string): string;
    getOwnerSecret(): string;
}
