import { check, nonce } from '@keewebx/crypto';
import { isMeshFillOrigin, readBody, readHeader, values, type MeshFillValues } from './protocol';
import { FillSession, type MeshFillEndpoint } from './session';
import { openConnectClient, type ClientNetwork, type ConnectProfile } from './profile';

export { isMeshFillOrigin, type MeshFillValues } from './protocol';
export { browserScope, isConnectLoginSite } from '@keewebx/p2p/pairing';
export type { MeshFillEndpoint } from './session';

export interface MeshFillClient extends MeshFillEndpoint {
    /** Exact canonical HTTPS origin obtained from the trusted browsing context. */
    origin: string;
}

class Client extends FillSession<MeshFillValues | null> {
    private readonly id = nonce();
    private readonly origin: string;
    private pending?: MeshFillValues | null;

    constructor(options: MeshFillClient) {
        super(options, 'client');
        this.origin = options.origin;
        check(isMeshFillOrigin(this.origin), 'invalid origin');
        this.signal.addEventListener('abort', () => { this.pending = undefined; }, { once: true });
    }

    protected async ready() {
        await this.send('request', this.id, [this.origin]);
    }

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { operation, id } = readHeader(fields);
        check(id === this.id, 'wrong request');
        if (this.pending !== undefined) {
            check(operation === 'done' && !bytes, 'unconfirmed receipt');
            this.finish(this.pending);
            return;
        }
        let result: MeshFillValues | null = null;
        if (operation === 'fill') {
            const [origin, username, password] = readBody(bytes, 3);
            check(origin === this.origin, 'wrong site');
            result = values({ username, password });
        } else {
            check(operation === 'denied' && !bytes, 'unexpected response');
        }
        // Closing here can overtake the ACK on WebRTC. Do not release the response
        // until the provider has verified our receipt and signed its final decision.
        await this.send('ack', id);
        this.guard();
        this.pending = result;
    }
}

/** Returns null for any denial. Recheck the document and form before using each field. */
export async function requestMeshFill(options: MeshFillClient): Promise<MeshFillValues | null> {
    return new Client(options).run();
}

// A probe is a separate signed session. Never send a site or accept a fill response here.
class PresenceProbe extends FillSession<void> {
    private readonly id = nonce();
    private acknowledged = false;

    constructor(endpoint: MeshFillEndpoint) {
        super(endpoint, 'client');
    }

    protected async ready() {
        await this.send('ping', this.id);
    }

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { operation, id } = readHeader(fields);
        check(!bytes && id === this.id, 'invalid presence response');
        if (this.acknowledged) {
            check(operation === 'done', 'unconfirmed presence');
            return this.finish();
        }
        check(operation === 'pong', 'unexpected presence response');
        await this.send('ack', id);
        this.acknowledged = true;
    }
}

/** Proves reachability of the selected key only. It says nothing about vault or entry access. */
export async function probeDirectProvider(network: ClientNetwork, profile: ConnectProfile,
    signal: AbortSignal, providerKey: string): Promise<void> {
    check(typeof providerKey === 'string', 'missing provider');
    const endpoint = await openConnectClient(network, profile, profile.link.origin, signal, providerKey);
    await new PresenceProbe(endpoint).run();
    signal.throwIfAborted();
}

/** One fresh request to the paired owner or an explicitly selected key
 * from its authenticated directory. Never try a second host on denial. */
export async function requestDirectFill(network: ClientNetwork, profile: ConnectProfile, origin: string,
    signal: AbortSignal, providerKey?: string) {
    const endpoint = await openConnectClient(network, profile, origin, signal, providerKey);
    const response = await requestMeshFill(endpoint);
    signal.throwIfAborted();
    return response;
}

export { openConnectClient, type ConnectProfile, type ClientNetwork };
export { joinConnect } from './profile';
export { receiveDirectDirectory } from './query-channel';
export { ConnectPairingError, isConnectOwnerInvitation, type ConnectOwnerReview } from './pair';
export { requestMemberFill } from './request-member';
export type { FillGrant } from './delegation';
export { receiveClientGrant } from './grant-delivery';
