import { check, generateIdentity, identity } from '@keewebx/crypto';
import type { PairTransport, Network } from '@keewebx/p2p/transport';
import { connectRoute, pairConnect, providerLink, type ConnectLink, type ConnectOwnerReview } from './pair';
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
    origin: string;
    signal: AbortSignal;
    confirm(code: string, signal: AbortSignal, owner?: ConnectOwnerReview): Promise<boolean>;
} & ({ invitation: string } | { showRequest(text: string): void; temporary?: boolean })): Promise<ConnectProfile> {
    const { network, transport, origin, signal, confirm } = options;
    signal.throwIfAborted();
    const keys = await generateIdentity();
    const link = await pairConnect({
        identity: await identity(keys), network, transport, signal, origin,
        intent: 'invitation' in options ? { invitation: options.invitation } :
            { showBrowserRequest: true, temporary: options.temporary },
        confirm,
        invite(text) {
            check('showRequest' in options, 'unexpected invitation');
            options.showRequest(text);
        }
    });
    signal.throwIfAborted();
    return Object.freeze({ keys, link });
}

/** Restore a private companion record, never a key or endpoint supplied by the form page. */
export async function openConnectClient({ network, transport }: ClientNetwork, profile: ConnectProfile,
    origin: string, signal: AbortSignal, providerKey = profile.link.ownerKey): Promise<MeshFillClient> {
    signal.throwIfAborted();
    const link = await providerLink(profile.link, providerKey);
    check(link.origin === origin, 'site not paired');
    const me = await identity(profile.keys);
    check(me.publicKey === link.clientKey, 'wrong client');
    const route = await connectRoute(link, network);
    signal.throwIfAborted();
    return { identity: me, peerKey: providerKey, origin, signal, transport, route, current: () => !signal.aborted };
}
