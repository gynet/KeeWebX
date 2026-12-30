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
    readonly intent: { networkId: string } | { invitation: string };
    invite(text: string): void;
    confirm(code: string, signal: AbortSignal): Promise<boolean>;
    /** Issuer only. Reject before sending the signed saved receipt if the grant cannot be issued. */
    prepareAdmission?(link: ConnectLink, signal: AbortSignal): Promise<void>;
}

const purpose = 'kwx/connect-pair/1';
const lifetimeMs = 120_000;
const validKey = (key: string) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);

function readIntent(intent: PairInput['intent']) {
    if ('networkId' in intent) {
        check(!('invitation' in intent) && isDigest(intent.networkId), 'invalid network');
        return { networkId: intent.networkId, admission: nonce(), invitation: undefined };
    }
    const text = intent.invitation;
    check(typeof text === 'string' && text.length < 512, 'invalid invitation');
    const tuple = JSON.parse(text);
    check(Array.isArray(tuple) && tuple.length === 4 && JSON.stringify(tuple) === text, 'invalid invitation');
    const [tag, networkId, admission, invitation]: unknown[] = tuple;
    check(tag === purpose && isDigest(networkId) && isDigest(admission) && typeof invitation === 'string' &&
        parseInvitation(invitation).version === 'kwx2', 'invalid invitation');
    return { networkId, admission, invitation };
}

class ConnectPairing {
    private readonly lifetime = new AbortController();
    private readonly started = Date.now();
    private readonly deadline = performance.now() + lifetimeMs;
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
    }

    private readonly current = () => !this.lifetime.signal.aborted && !this.input.signal.aborted &&
        this.input.identity.publicKey === this.local && Date.now() >= this.started &&
        Date.now() < this.started + lifetimeMs && performance.now() < this.deadline;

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
        const { networkId, admission, invitation } = this.intent;
        const owner = invitation === undefined;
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
        const { networkId, admission, invitation } = this.intent;
        // Both hosts supply the origin independently. pair() binds this purpose,
        // the issuer tag, the two keys and channel bindings before comparison.
        const scope = JSON.stringify([purpose, networkId, admission, origin]);
        const timer = setTimeout(this.fail, lifetimeMs);
        try {
            return await new Promise<ConnectLink>((resolve, reject) => {
                this.reject = reject;
                if (!this.current()) return this.fail();
                signal.addEventListener('abort', this.fail, { once: true });
                void pair(transport, identity, scope, network, invitation, {
                    current: this.current,
                    invite: text => this.input.invite(JSON.stringify([purpose, networkId, admission, text])),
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

/** Separate the fill channel from pairing, roster and ordinary device routes. */
export async function connectRoute(link: ConnectLink, network: Network): Promise<Route> {
    const { networkId, ownerKey, clientKey, admission, secret, origin } = link;
    check(isDigest(networkId) && validKey(ownerKey) && validKey(clientKey) && ownerKey !== clientKey &&
        isDigest(admission) && isDigest(secret) && isMeshFillOrigin(origin), 'invalid Connect link');
    const seed = await hash(encode('kwx/connect-route/1', secret, networkId, ownerKey, clientKey, admission, origin).buffer);
    return route(seed, network, 'pair');
}
