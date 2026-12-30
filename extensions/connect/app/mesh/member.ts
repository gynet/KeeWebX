import type { Kdbx } from 'kdbxweb';
import {
    serveMemberFill, type FillGrant, type MeshFillApproval, type MeshFillEndpoint, type MeshFillRequest
} from '@keewebx/connect-sdk/mesh/provider';
import { AppFillApproval, type ApprovalHost } from './approval';
import { KdbxFillSource } from './kdbx';
import { requireConnectMesh, type ConnectMeshAccess } from '../mesh-dependency';

export interface MemberVaultHost {
    readonly mesh: ConnectMeshAccess;
    /** Local Mesh and vault pins. Never derive these from the incoming grant. */
    readonly networkId: string;
    readonly ownerKey: string;
    readonly vaultId: string;
    readonly rosterSignature: string;
    /** Independently pinned Vault Owner and a narrow view of the verified vault membership.
     * Network admission alone never gives a browser permission to release a login. */
    readonly vaultOwnerKey: string;
    readonly membership: {
        readonly checkpoint: { readonly ownerKey: string; readonly vaultId: string };
        guard(peer: string): (action: 'read' | 'forward') => void;
    };
    /** Only the explicitly selected, unlocked local copy may be returned. */
    database(): Kdbx | undefined;
    /** Check the active grant, member admission, roster and vault source synchronously. */
    authorized(grant: FillGrant): boolean;
    /** Re-read durable permission and vault state. Reject if unavailable or changed. */
    verifyAccess(grant: FillGrant): Promise<void>;
    confirm: ApprovalHost['confirm'];
}

// The SDK authenticates the client request and seals the approved response.
// Headless is the transport peer, never the principal shown to the approver.
class MemberSession {
    private readonly lifetime = new AbortController();
    private readonly signal: AbortSignal;
    private readonly selected: WeakSet<Kdbx>;
    private readonly source: KdbxFillSource;
    private requested = false;
    private readonly membership: MemberVaultHost['membership'];
    private readonly vaultOwnerKey: string;

    constructor(private readonly endpoint: MeshFillEndpoint, private readonly grant: FillGrant,
        private readonly origin: string, private readonly host: MemberVaultHost) {
        if (!endpoint.signal || endpoint.signal.aborted) throw Error('Member session required');
        this.signal = AbortSignal.any([endpoint.signal, this.lifetime.signal, requireConnectMesh(host.mesh)]);
        const db = host.database();
        if (!db) throw Error('Member vault unavailable');
        this.selected = new WeakSet([db]);
        this.membership = host.membership;
        this.vaultOwnerKey = host.vaultOwnerKey;
        if (!this.current()) throw Error('Member access expired');
        this.source = new KdbxFillSource(() => host.database(), origin);
    }

    // A transient loss of authority permanently retires this request.
    private readonly current = () => {
        if (this.signal.aborted) return false;
        try {
            const { grant, endpoint, host } = this;
            if (host.membership !== this.membership || host.vaultOwnerKey !== this.vaultOwnerKey ||
                this.membership.checkpoint.ownerKey !== this.vaultOwnerKey ||
                this.membership.checkpoint.vaultId !== grant.vaultId) throw Error('Vault access changed');
            const requireAccess = this.membership.guard(endpoint.identity.publicKey);
            requireAccess('read');
            requireAccess('forward');
            const now = Date.now();
            const db = host.database();
            if (db && this.selected.has(db) && host.networkId === grant.networkId && host.ownerKey === grant.ownerKey &&
                host.vaultId === grant.vaultId && host.rosterSignature === grant.rosterSignature &&
                endpoint.identity.publicKey === grant.memberKey &&
                endpoint.peerKey === grant.nodeKey && grant.issued <= now && now < grant.expires &&
                endpoint.current() === true && host.authorized(grant) === true && !this.signal.aborted) return true;
        } catch { /* An unavailable authority cannot approve a fill. */ }
        this.lifetime.abort();
        return false;
    };

    private async verify(signal: AbortSignal) {
        if (!this.current() || signal.aborted) return false;
        try {
            const result: unknown = await this.host.verifyAccess(this.grant);
            if (result === undefined) return this.current() && !signal.aborted;
        } catch { /* Never expose storage and permission errors to the requester. */ }
        this.lifetime.abort();
        return false;
    }

    private readonly approve = async (request: MeshFillRequest, cancel: AbortSignal): Promise<MeshFillApproval | null> => {
        if (this.requested || request.peerKey !== this.grant.clientKey || request.origin !== this.origin) return null;
        this.requested = true;
        const signal = AbortSignal.any([this.signal, cancel]);
        if (!await this.verify(signal)) return null;
        const gate = new AppFillApproval({
            epoch: () => Number(!this.current()),
            permits: (peer, site) => peer === this.grant.clientKey && site === this.origin && this.current(),
            select: site => this.source.select(site),
            confirm: async (client, entry, active) => {
                if (!this.current() || active.aborted) return false;
                if (await this.host.confirm(client, entry, active) !== true) return false;
                // A different tab could withdraw permission while the prompt is open.
                return this.verify(active);
            },
            read: pin => this.source.read(pin)
        });
        const approval = await gate.decide(request, signal);
        return approval?.current() ? approval : null;
    };

    async serve() {
        try {
            await serveMemberFill({ ...this.endpoint, current: this.current, signal: this.signal },
                this.grant, this.origin, this.approve, this.host);
        } finally {
            this.lifetime.abort();
        }
    }
}

/** One request only. Abort options.signal on lock, revoke, vault close or profile change,
 * even when resuming the same database or permissions immediately afterward. */
export async function serveUnlockedMember(options: MeshFillEndpoint, grant: FillGrant, origin: string, host: MemberVaultHost) {
    // Preserve all fields for the SDK's exact schema check without running getters
    // or retaining a mutable reference while signature verification is pending.
    const fields = Object.getOwnPropertyDescriptors(grant);
    if (Array.isArray(grant) || Object.values(fields).some(field => !('value' in field))) {
        throw Error('Invalid member grant');
    }
    const snapshot: FillGrant = Object.freeze(Object.create(null, fields));
    await new MemberSession(options, snapshot, origin, host).serve();
}
