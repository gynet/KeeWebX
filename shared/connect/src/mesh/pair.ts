import { check, encode, hash, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { pair, parseInvitation, route, type Pair } from '@keewebx/p2p/pairing';
import type { Network, PairTransport, Route } from '@keewebx/p2p/transport';
import { isMeshFillOrigin } from './protocol';

/** A private rendezvous, never a device, sync or storage grant. */
export interface ConnectLink {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly clientKey: string;
    readonly origin: string;
    readonly admission: string;
    readonly secret: string;
}

interface PairInput {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: Identity;
    readonly origin: string;
    readonly signal: AbortSignal;
    readonly intent: { networkId: string; browserRequest?: string } | { invitation: string } | { showBrowserRequest: true };
    invite(text: string): void;
    confirm(code: string, signal: AbortSignal): Promise<boolean>;
    /** Owner only. Reject before sending the signed saved receipt if the grant cannot be issued. */
    prepareAdmission?(link: ConnectLink, signal: AbortSignal): Promise<void>;
}

const purpose = 'kwx/connect-pair/1';
const requestPurpose = 'kwx/connect-request/1';
const lifetimeMs = 120_000;
const validKey = (key: string) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);

function readBrowserRequest(text: string) {
    check(typeof text === 'string' && text.length < 384, 'invalid request');
    const tuple = JSON.parse(text);
    check(Array.isArray(tuple) && tuple.length === 3 && JSON.stringify(tuple) === text, 'invalid request');
    const [tag, expires, invitation] = tuple;
    const now = Date.now();
    check(tag === requestPurpose && Number.isSafeInteger(expires) && expires > now && expires <= now + lifetimeMs &&
        typeof invitation === 'string', 'invalid request');
    const parsed = parseInvitation(invitation);
    check(parsed.version === 'kwx2' && expires <= parsed.expiry &&
        JSON.stringify([parsed.version, parsed.expiry, parsed.secret, parsed.issuer]) === invitation, 'invalid request');
    return { expires: expires as number, invitation };
}

/** Validate camera input before opening discovery. A device invitation is never a Connect request. */
export function isConnectBrowserRequest(text: string) {
    try { readBrowserRequest(text); return true; } catch { return false; }
}

/** Browser-side camera filter for the existing owner-issued envelope. */
export function isConnectOwnerInvitation(text: string) {
    try { readIntent({ invitation: text }); return true; } catch { return false; }
}

interface Intent {
    owner: boolean;
    networkId?: string;
    admission?: string;
    invitation?: string;
    requestExpires?: number;
}

function readIntent(intent: PairInput['intent']): Intent {
    if ('networkId' in intent) {
        check(!('invitation' in intent) && !('showBrowserRequest' in intent) && isDigest(intent.networkId), 'invalid network');
        if (intent.browserRequest !== undefined) {
            const { expires, invitation } = readBrowserRequest(intent.browserRequest);
            return { owner: true, networkId: intent.networkId, requestExpires: expires, invitation };
        }
        return { owner: true, networkId: intent.networkId, admission: nonce() };
    }
    if ('showBrowserRequest' in intent) {
        check(intent.showBrowserRequest === true && !('invitation' in intent), 'invalid request');
        return { owner: false, requestExpires: Date.now() + lifetimeMs };
    }
    const text = intent.invitation;
    check(typeof text === 'string' && text.length < 512, 'invalid invitation');
    const tuple = JSON.parse(text);
    check(Array.isArray(tuple) && tuple.length === 4 && JSON.stringify(tuple) === text, 'invalid invitation');
    const [tag, networkId, admission, invitation]: unknown[] = tuple;
    check(tag === purpose && isDigest(networkId) && isDigest(admission) && typeof invitation === 'string' &&
        parseInvitation(invitation).version === 'kwx2', 'invalid invitation');
    return { owner: false, networkId, admission, invitation };
}

class ConnectPairing {
    private readonly lifetime = new AbortController();
    private readonly started = Date.now();
    private readonly expires: number;
    private readonly deadline: number;
    private readonly local: string;
    private readonly intent: ReturnType<typeof readIntent>;
    private job?: Awaited<ReturnType<typeof pair>>;
    private decision?: Promise<void>;
    private confirmed = false;
    private staged?: ConnectLink;
    private reject!: (reason: Error) => void;

    constructor(private readonly input: PairInput) {
        this.local = input.identity.publicKey;
        check(validKey(this.local) && isMeshFillOrigin(input.origin), 'invalid pairing');
        this.intent = readIntent(input.intent);
        this.expires = this.intent.requestExpires ?? this.started + lifetimeMs;
        this.deadline = performance.now() + (this.expires - this.started);
    }

    private readonly current = () => !this.lifetime.signal.aborted && !this.input.signal.aborted &&
        this.input.identity.publicKey === this.local && Date.now() >= this.started &&
        Date.now() < this.expires && performance.now() < this.deadline;

    private readonly fail = () => {
        if (this.lifetime.signal.aborted) return;
        this.lifetime.abort();
        this.job?.stop();
        this.reject(Error('Connect pairing unavailable'));
    };

    private async compare(code: string) {
        check(this.current() && !this.decision, 'unexpected comparison');
        const approved = await this.input.confirm(code, this.lifetime.signal);
        check(approved === true && this.current(), 'pairing refused');
        this.confirmed = true;
        if (this.intent.invitation === undefined) {
            check(this.job?.accept, 'missing approval');
            await this.job.accept();
        }
    }

    private async stage(peer: Pair) {
        check(this.current() && this.confirmed && !this.staged && validKey(peer.key) &&
            peer.key !== this.local && isDigest(peer.secret), 'invalid peer');
        const { networkId, owner } = this.intent;
        check(isDigest(networkId), 'missing network');
        // A browser cannot choose its own admission ID. Both peers contribute
        // fresh randomness to the pairing secret after comparing codes.
        const admission = this.intent.admission ??
            await hash(encode(requestPurpose, peer.secret, networkId, this.input.origin).buffer);
        check(this.current(), 'pairing expired');
        const link = Object.freeze({
            networkId, admission, secret: peer.secret, origin: this.input.origin,
            ownerKey: owner ? this.local : peer.key, clientKey: owner ? peer.key : this.local
        });
        if (owner) await this.input.prepareAdmission?.(link, this.lifetime.signal);
        check(this.current(), 'pairing expired');
        this.staged = link;
    }

    async run(): Promise<ConnectLink> {
        const { identity, network, origin, signal, transport } = this.input;
        const { networkId, admission, invitation, requestExpires } = this.intent;
        // Both hosts supply the origin independently. pair() binds this purpose,
        // the issuer tag, the two keys and channel bindings before comparison.
        const scope = JSON.stringify(requestExpires ? [requestPurpose, requestExpires, origin] :
            [purpose, networkId, admission, origin]);
        const timer = setTimeout(this.fail, this.expires - Date.now());
        try {
            return await new Promise<ConnectLink>((resolve, reject) => {
                this.reject = reject;
                if (!this.current()) return this.fail();
                signal.addEventListener('abort', this.fail, { once: true });
                void pair(transport, identity, scope, network, invitation, {
                    current: this.current,
                    invite: text => this.input.invite(JSON.stringify(requestExpires ?
                        [requestPurpose, requestExpires, text] : [purpose, networkId, admission, text])),
                    // In QR mode only the scanning Owner knows the network.
                    // Send its ID after consent, outside device enrollment.
                    joinContext: requestExpires ? networkId ?? (id => { this.intent.networkId = id; }) : undefined,
                    compare: code => { this.decision = this.compare(code).catch(this.fail); },
                    // Only the issuer has an accept button in the transport API.
                    // The scanner must also consent before it sends a signed join.
                    beforeJoin: async () => {
                        await this.decision;
                        return this.confirmed && this.current();
                    },
                    paired: peer => this.stage(peer),
                    complete: () => {
                        if (this.current() && this.staged) resolve(this.staged);
                        else this.fail();
                    },
                    failed: this.fail
                }).then(job => {
                    this.job = job;
                    if (!this.current()) job.stop();
                }, this.fail);
            });
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', this.fail);
            this.lifetime.abort();
            this.job?.stop();
            this.staged = undefined;
        }
    }
}

export async function pairConnect(input: PairInput): Promise<ConnectLink> {
    try {
        return await new ConnectPairing({ ...input }).run();
    } catch {
        // Parser and transport errors can contain invitation text.
        throw Error('Connect pairing unavailable');
    }
}

export function checkedLink(link: ConnectLink): ConnectLink {
    const { networkId, ownerKey, clientKey, admission, secret, origin } = link;
    check(isDigest(networkId) && validKey(ownerKey) && validKey(clientKey) && ownerKey !== clientKey &&
        isDigest(admission) && isDigest(secret) && isMeshFillOrigin(origin), 'invalid Connect link');
    return Object.freeze({ networkId, ownerKey, clientKey, admission, secret, origin });
}

/** Deliver only this scoped link to an authorized provider. The original
 * owner stays pinned. No other member gets the owner's pairing secret. */
export async function providerLink(link: ConnectLink, providerKey: string): Promise<ConnectLink> {
    const source = checkedLink(link);
    const { networkId, ownerKey, clientKey, admission, secret, origin } = source;
    check(validKey(providerKey) && providerKey !== clientKey, 'invalid provider');
    if (providerKey === ownerKey) return source;
    const scoped = await hash(encode('kwx/connect-provider/1', secret, networkId, ownerKey, clientKey,
        admission, origin, providerKey).buffer);
    return Object.freeze({ ...source, secret: scoped });
}

/** Separate the fill channel from pairing, roster and ordinary device routes. */
export async function connectRoute(link: ConnectLink, network: Network): Promise<Route> {
    const { networkId, ownerKey, clientKey, admission, secret, origin } = checkedLink(link);
    const seed = await hash(encode('kwx/connect-route/1', secret, networkId, ownerKey, clientKey, admission, origin).buffer);
    return route(seed, network, 'pair');
}
