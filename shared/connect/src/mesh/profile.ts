import { check, generateIdentity, identity } from '@keewebx/crypto';
import type { PairTransport, Network } from '@keewebx/p2p/transport';
import { connectRoute, pairConnect, type ConnectLink } from './pair';
import type { MeshFillClient } from './client';

export interface ConnectProfile {
    readonly keys: CryptoKeyPair;
    readonly link: ConnectLink;
}

export interface ClientNetwork {
    readonly transport: PairTransport;
    readonly network: Network;
}

/** Trusted companion only. Every installation/pairing gets a key distinct from every sync identity. */
export async function joinConnect(options: ClientNetwork & {
    invitation: string;
    origin: string;
    signal: AbortSignal;
    confirm(code: string, signal: AbortSignal): Promise<boolean>;
}): Promise<ConnectProfile> {
    const { network, transport, invitation, origin, signal, confirm } = options;
    signal.throwIfAborted();
    const keys = await generateIdentity();
    const link = await pairConnect({
        identity: await identity(keys), network, transport, signal, origin,
        intent: { invitation }, confirm, invite() { throw Error('Unexpected invitation'); }
    });
    signal.throwIfAborted();
    return Object.freeze({ keys, link });
}

/** Restore a private companion record, never a key or endpoint supplied by the form page. */
export async function openConnectClient({ network, transport }: ClientNetwork, profile: ConnectProfile,
    origin: string, signal: AbortSignal): Promise<MeshFillClient> {
    signal.throwIfAborted();
    const link = Object.freeze({ ...profile.link });
    check(link.origin === origin, 'site not paired');
    const me = await identity(profile.keys);
    check(me.publicKey === link.clientKey, 'wrong client');
    const route = await connectRoute(link, network);
    signal.throwIfAborted();
    return { identity: me, peerKey: link.ownerKey, origin, signal, transport, route, current: () => !signal.aborted };
}
