import {
    controlRoute, sendControl, type FillGrant, type MemberTarget, type MeshFillEndpoint, type Network
} from '@keewebx/connect-sdk/mesh/provider';

export interface DelegationPolicy {
    /** Trusted owner UI selection. Never obtain this pairing secret from Connect. */
    readonly nodeSecret: string;
    readonly memberSecret: string;
    readonly target: MemberTarget;
    readonly ttlMs: number;
    /** The host verifies vault authority and the approver's rights independently of network membership. */
    authorized(target: MemberTarget): boolean;
    confirm(client: { readonly origin: string; readonly clientKey: string }, target: MemberTarget, ttlMs: number, signal: AbortSignal): Promise<boolean>;
}

type Control = Pick<MeshFillEndpoint, 'identity' | 'transport' | 'current'> & {
    network: Network;
    signal: AbortSignal;
};

/** Also works after an owner reconnect, with the original node pairing and grant ID.
 * Resolve only when the pinned node has acknowledged removal. No KDBX required.
 */
export async function withdrawDelegation(owner: Control, grant: FillGrant, nodeSecret: string) {
    owner.signal.throwIfAborted();
    if (grant.ownerKey !== owner.identity.publicKey || !owner.current()) throw Error('Not the current issuer');
    const route = await controlRoute(owner.network, grant.networkId, grant.ownerKey, grant.nodeKey, nodeSecret);
    await sendControl({ ...owner, route, peerKey: grant.nodeKey }, { op: 'revoke', id: grant.id });
}
