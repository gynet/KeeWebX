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

// Internal, Beta-only. A restricted link is never a device secret or a sync peer.
export interface AutofillLink {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly clientKey: string;
    readonly origin: string;
    readonly admission: string;
    readonly secret: string;
}

type VaultFile = import('models/file-model').FileModel;
type LookupProtocol = 'connect.lookup.v1';

/** Local, short-lived capability. Never serialize the files or expose them to the client. */
export interface AutofillLookup {
    readonly identity: ConnectVaultBinding['identity'];
    readonly link: AutofillLink;
    readonly files: readonly VaultFile[];
    /** An untracked copy gets no orderable head or reusable version reference. */
    version(file: VaultFile, queryId: string): Promise<Readonly<{
        vaultRef: string; head: string | null; ancestors: readonly string[]; complete: boolean; superseded: boolean;
    }>>;
    references(file: VaultFile, queryId: string, entryId: string): Promise<Readonly<{
        vaultRef: string; entryRef: string; versionRef: string;
    }> | undefined>;
    readonly signal: AbortSignal;
    current(): boolean;
    verify(): Promise<void>;
}

export interface AutofillHost {
    readonly identity: ConnectVaultBinding['identity'];
    readonly network: ConnectNetwork;
    readonly transport: ConnectTransport;
    readonly signal: AbortSignal;
    readonly owner: boolean;
    readonly networkId: string;
    readonly providers: readonly string[];
    readonly clients: readonly AutofillLink[];
    readonly atBrowserLimit: boolean;
    register(link: AutofillLink, routes: ReadonlyMap<string, string>, pairingActive?: () => boolean): Promise<void>;
    /** Network owner only. Returns the providers still bound to this browser. Never grants vault access. */
    updateProviders(admission: string, routes: ReadonlyMap<string, string>, current?: () => boolean): Promise<readonly string[]>;
    remove(admission: string): Promise<void>;
    /** Omission preserves the fill-only scope of older callers and persisted grants. */
    grant(file: VaultFile, admission: string, allow: boolean, protocol?: LookupProtocol): Promise<void>;
    granted(file: VaultFile, admission: string): Promise<boolean>;
    permission(file: VaultFile, admission: string): Promise<'fill' | LookupProtocol | undefined>;
    lookup(admission: string, signal: AbortSignal): Promise<AutofillLookup>;
    /** Inspection never binds an incoming share to the local copy. */
    allows(file: VaultFile, admission: string, mode?: 'inspect'): Promise<boolean>;
    verify(): Promise<void>;
}
