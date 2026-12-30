import { check, encode, hash, identity, isDigest } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import type { Network } from '@keewebx/p2p/transport';
import { siteTag, verifyFillGrant, type FillGrant, type MemberTarget } from './delegation';
import type { ClientNetwork, ConnectProfile } from './profile';
import { sendOffer, receiveOffer } from './query-channel';
import type { MeshFillEndpoint } from './session';

type Host = Pick<MeshFillEndpoint, 'identity' | 'transport' | 'current'> & { signal: AbortSignal; network: Network };
type Destination = 'client' | 'member';

// Only the two participants in an existing pairing can derive this rendezvous.
// Do not put a URL, vault identifier, account name or grant into discovery.
async function deliveryRoute(network: Network, role: Destination, networkId: string,
    owner: string, peer: string, secret: string) {
    check(isDigest(networkId) && isDigest(secret) && owner !== peer, 'Missing delivery pairing');
    const digest = await hash(encode('kwx/connect-offer/1', role, networkId, owner, peer, secret).buffer);
    return route(digest, network, 'pair');
}

export async function deliverGrant(host: Host, role: Destination, grant: FillGrant, secret: string) {
    const { ownerKey, networkId } = grant;
    const peerKey = role === 'member' ? grant.memberKey : grant.clientKey;
    check(host.identity.publicKey === ownerKey, 'Unexpected issuer');
    const address = await deliveryRoute(host.network, role, networkId, ownerKey, peerKey, secret);
    await sendOffer({ ...host, route: address, peerKey }, grant);
}

async function receive(host: Host, role: Destination, networkId: string, ownerKey: string, secret: string,
    origin: string, accept: (verified: FillGrant) => boolean) {
    const key = host.identity.publicKey;
    const address = await deliveryRoute(host.network, role, networkId, ownerKey, key, secret);
    let scope: FillGrant | undefined;
    await receiveOffer({ ...host, route: address, peerKey: ownerKey }, async input => {
        const verified = await verifyFillGrant(input, { networkId, ownerKey });
        check((role === 'member' ? verified.memberKey : verified.clientKey) === key &&
            await siteTag(verified.id, origin) === verified.site && accept(verified) === true, 'Unexpected grant');
        scope = verified;
    });
    host.signal.throwIfAborted();
    check(scope && host.current() && Date.now() < scope.expires, 'Delivery interrupted');
    return scope;
}

export async function receiveClientGrant(channel: ClientNetwork, profile: ConnectProfile, signal: AbortSignal) {
    const { networkId, ownerKey, secret, origin, admission, clientKey } = profile.link;
    const local = await identity(profile.keys);
    check(local.publicKey === clientKey, 'Unexpected client');
    return receive({ ...channel, identity: local, signal, current: () => !signal.aborted },
        'client', networkId, ownerKey, secret, origin, grant => grant.admission === admission);
}

export function receiveMemberGrant(host: Host, pin: Pick<FillGrant, 'networkId' | 'ownerKey'> &
    Omit<MemberTarget, 'memberKey'>, ownerSecret: string, origin: string, authorized: (grant: FillGrant) => boolean) {
    const { networkId, ownerKey, nodeKey, rosterSignature, vaultId } = pin;
    return receive(host, 'member', networkId, ownerKey, ownerSecret, origin, grant =>
        grant.nodeKey === nodeKey && grant.rosterSignature === rosterSignature &&
        grant.vaultId === vaultId && authorized(grant));
}
