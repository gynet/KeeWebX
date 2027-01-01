import { check, encode, hash, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { browserScope, isTemporaryInvitation, pair, pairTemporary, parseInvitation, route,
    type Pair, type PairDeclaration, type PairFailure, type PairReview } from '@keewebx/p2p/pairing';
import type { Network, PairTransport, Route } from '@keewebx/p2p/transport';
import { isMeshFillOrigin } from './protocol';

/** A private rendezvous, never a device, sync or storage grant. */
export interface ConnectLink {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly clientKey: string;
    /** Signed admission scope. An exact origin for old profiles, browserScope for Sites. */
    readonly origin: string;
    readonly admission: string;
    readonly secret: string;
}

/** Display-only details from a verified temporary handshake. */
export interface ConnectOwnerReview {
    readonly name: string;
    readonly key: string;
}

/** Safe diagnostics only. Never pass a transport exception or invitation to the page. */
export class ConnectPairingError extends Error {
    constructor(readonly reason?: PairFailure) {
        super('Connect pairing unavailable');
    }
}

type OwnerIntent = { networkId: string; browserRequest?: string } &
    ({ temporary?: false } | { temporary: true; name: string });

interface PairInput {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: Identity;
    readonly origin: string;
    readonly signal: AbortSignal;
    readonly intent: OwnerIntent | { invitation: string } |
        { showBrowserRequest: true; temporary?: boolean };
    invite(text: string): void;
    confirm(code: string, signal: AbortSignal, owner?: ConnectOwnerReview): Promise<boolean>;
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

/** Filter camera input locally. A temporary code proves no role until the signed comparison. */
export function isConnectOwnerInvitation(text: string, allowTemporary = true) {
    try { return !readIntent({ invitation: text }).temporary || allowTemporary; } catch { return false; }
}

interface Intent {
    owner: boolean;
    temporary?: boolean;
    ownerName?: string;
    networkId?: string;
    admission?: string;
    invitation?: string;
    requestExpires?: number;
}

function readIntent(intent: PairInput['intent']): Intent {
    if ('networkId' in intent) {
        check(!('invitation' in intent) && !('showBrowserRequest' in intent) && isDigest(intent.networkId), 'invalid network');
        if (intent.temporary) {
            check(intent.browserRequest === undefined || isTemporaryInvitation(intent.browserRequest),
                'invalid temporary request');
            return { owner: true, temporary: true, ownerName: intent.name,
                networkId: intent.networkId, invitation: intent.browserRequest };
        }
        if (intent.browserRequest !== undefined) {
            const { expires, invitation } = readBrowserRequest(intent.browserRequest);
            return { owner: true, networkId: intent.networkId, requestExpires: expires, invitation };
        }
        return { owner: true, networkId: intent.networkId, admission: nonce() };
    }
    if ('showBrowserRequest' in intent) {
        check(intent.showBrowserRequest === true && !('invitation' in intent), 'invalid request');
        return { owner: false, temporary: intent.temporary === true, requestExpires: Date.now() + lifetimeMs };
    }
    const text = intent.invitation;
    check(typeof text === 'string' && text.length < 512, 'invalid invitation');
    if (isTemporaryInvitation(text)) return { owner: false, temporary: true, invitation: text };
    const tuple = JSON.parse(text);
    check(Array.isArray(tuple) && tuple.length === 4 && JSON.stringify(tuple) === text, 'invalid invitation');
    const [tag, networkId, admission, invitation]: unknown[] = tuple;
    check(tag === purpose && isDigest(networkId) && isDigest(admission) && typeof invitation === 'string' &&
        parseInvitation(invitation).version === 'kwx2', 'invalid invitation');
    return { owner: false, networkId, admission, invitation };
}

class ConnectPairing {
    failure?: PairFailure;
    private readonly lifetime = new AbortController();
    private readonly started = Date.now();
    private readonly expires: number;
    private readonly deadline: number;
    private readonly local: string;
    private readonly intent: ReturnType<typeof readIntent>;
    private job?: Awaited<ReturnType<typeof pair>>;
    private decision?: Promise<void>;
    private confirmed = false;
    private reviewed?: PairReview;
    private staged?: ConnectLink;
    private reject!: (reason: Error) => void;

    constructor(private readonly input: PairInput) {
        this.local = input.identity.publicKey;
        this.intent = readIntent(input.intent);
        check(validKey(this.local) && (isMeshFillOrigin(input.origin) ||
            (input.origin === browserScope && this.intent.temporary === true)), 'invalid pairing');
        this.expires = this.intent.requestExpires ?? this.started + lifetimeMs;
        this.deadline = performance.now() + (this.expires - this.started);
    }

    private readonly current = () => !this.lifetime.signal.aborted && !this.input.signal.aborted &&
        this.input.identity.publicKey === this.local && Date.now() >= this.started &&
        Date.now() < this.expires && performance.now() < this.deadline &&
        (!this.reviewed || Date.now() < this.reviewed.expiry);

    private readonly fail = () => {
        if (this.lifetime.signal.aborted) return;
        this.lifetime.abort();
        this.job?.stop();
        this.reject(Error('Connect pairing unavailable'));
    };

    private approvedReview(review: PairReview) {
        // The transport reuses its frozen, signed review for approval and save.
        return this.current() && this.confirmed && review === this.reviewed;
    }

    private async compare(code: string, review?: PairReview) {
        check(this.current() && !this.decision, 'unexpected comparison');
        let owner: ConnectOwnerReview | undefined;
        if (this.intent.temporary) {
            check(review && review.kind === 'connect' && review.origin === this.input.origin &&
                validKey(review.key) && review.key !== this.local && isDigest(review.networkId) &&
                Date.now() < review.expiry, 'invalid pairing');
            if (this.intent.owner) {
                check(review.remote.role === 'connect' && review.remote.origin === this.input.origin &&
                    review.ownerKey === this.local && review.networkId === this.intent.networkId, 'invalid browser');
            } else {
                check(review.remote.role === 'owner' && review.key === review.ownerKey, 'invalid owner');
                owner = { name: review.remote.name, key: review.key };
            }
            this.reviewed = review;
        }
        const approved = await this.input.confirm(code, this.lifetime.signal, owner);
        check(approved === true && this.current(), 'pairing refused');
        this.confirmed = true;
        if (this.intent.temporary || this.intent.invitation === undefined) {
            check(this.job?.accept, 'missing approval');
            await this.job.accept();
        }
    }

    private async stage(peer: Pair, review?: PairReview) {
        check(this.current() && this.confirmed && !this.staged && validKey(peer.key) &&
            peer.key !== this.local && isDigest(peer.secret), 'invalid peer');
        if (this.intent.temporary) {
            check(review && this.approvedReview(review) && peer.key === review.key, 'peer changed');
        }
        const { owner } = this.intent;
        const networkId = review?.networkId ?? this.intent.networkId;
        check(isDigest(networkId), 'missing network');
        const ownerKey = owner ? this.local : peer.key, clientKey = owner ? peer.key : this.local;
        const { origin } = this.input;
        const link = this.intent.admission ? checkedLink({
            networkId, admission: this.intent.admission, secret: peer.secret, origin, ownerKey, clientKey
        }) : await temporaryConnectLink(peer.secret, networkId, ownerKey, clientKey, origin);
        check(this.current(), 'pairing expired');
        if (owner) await this.input.prepareAdmission?.(link, this.lifetime.signal);
        check(this.current(), 'pairing expired');
        this.staged = link;
    }

    private start(complete: () => void) {
        const { identity, network, origin, transport } = this.input;
        const { networkId, admission, invitation, requestExpires } = this.intent;
        const common = {
            current: this.current, complete,
            failed: (reason?: PairFailure) => {
                if (this.lifetime.signal.aborted) return;
                this.failure = reason;
                this.fail();
            }
        };
        if (this.intent.temporary) {
            let declaration: PairDeclaration = { role: 'connect', origin };
            if (this.intent.owner) {
                check(this.intent.ownerName && networkId, 'missing owner');
                declaration = { role: 'owner', networkId, ownerKey: this.local, name: this.intent.ownerName };
            }
            return pairTemporary(transport, identity, network, invitation, {
                ...common, declaration, connectOrigin: this.intent.owner ? origin : undefined,
                invite: text => { if (this.current()) this.input.invite(text); },
                compare: (code, review) => { this.decision = this.compare(code, review).catch(this.fail); },
                beforeAccept: async review => this.approvedReview(review),
                paired: (peer, review) => this.stage(peer, review)
            });
        }
        // Both hosts supply the origin independently. pair() binds this purpose,
        // the issuer tag, the two keys and channel bindings before comparison.
        const scope = JSON.stringify(requestExpires ? [requestPurpose, requestExpires, origin] :
            [purpose, networkId, admission, origin]);
        return pair(transport, identity, scope, network, invitation, {
            ...common,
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
            paired: peer => this.stage(peer)
        });
    }

    async run(): Promise<ConnectLink> {
        const { signal } = this.input;
        const timer = setTimeout(() => {
            this.failure = 'expired';
            this.fail();
        }, this.expires - Date.now());
        try {
            return await new Promise<ConnectLink>((resolve, reject) => {
                this.reject = reject;
                if (!this.current()) return this.fail();
                signal.addEventListener('abort', this.fail, { once: true });
                void this.start(() => {
                    if (this.current() && this.staged) resolve(this.staged);
                    else this.fail();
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
    let pairing: ConnectPairing | undefined;
    try {
        pairing = new ConnectPairing({ ...input });
        return await pairing.run();
    } catch {
        // Parser and transport errors can contain invitation text.
        throw new ConnectPairingError(pairing?.failure);
    }
}

export function checkedLink(link: ConnectLink): ConnectLink {
    const { networkId, ownerKey, clientKey, admission, secret, origin } = link;
    check(isDigest(networkId) && validKey(ownerKey) && validKey(clientKey) && ownerKey !== clientKey &&
        isDigest(admission) && isDigest(secret) && (isMeshFillOrigin(origin) || origin === browserScope), 'invalid Connect link');
    return Object.freeze({ networkId, ownerKey, clientKey, admission, secret, origin });
}

/** Both endpoints derive the same admission from the fresh pairing secret.
 * Only a verified pairing and a separate signed grant authorize a browser. */
export async function temporaryConnectLink(secret: string, networkId: string, ownerKey: string,
    clientKey: string, origin: string): Promise<ConnectLink> {
    const admission = await hash(encode(requestPurpose, secret, networkId, origin).buffer);
    return checkedLink({ networkId, ownerKey, clientKey, origin, admission, secret });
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
    check(isMeshFillOrigin(origin), 'site required for legacy fill');
    const seed = await hash(encode('kwx/connect-route/1', secret, networkId, ownerKey, clientKey, admission, origin).buffer);
    return route(seed, network, 'pair');
}
