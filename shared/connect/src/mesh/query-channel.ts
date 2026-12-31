import { check, encode, hash, identity, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import type { Network } from '@keewebx/p2p/transport';
import { FillSession, type MeshFillEndpoint } from './session';
import { exact, queryKey, type FillGrant } from './delegation';
import type { LiveRequest, LiveReply } from './live-box';
import { checkedLink, type ConnectLink } from './pair';
import type { ClientNetwork, ConnectProfile } from './profile';

const purposes = {
    directory: 'kwx/connect-directory/1',
    offer: 'kwx/connect-offer/1',
    control: 'kwx/connect-control/1',
    query: 'kwx/connect-query/1',
    approve: 'kwx/connect-approve/1'
};
type Purpose = keyof typeof purposes;
export type Command = { op: 'authorize'; grant: FillGrant } | { op: 'revoke'; id: string };

export async function controlRoute(network: Network, networkId: string, owner: string, node: string, secret: string) {
    check(isDigest(networkId) && queryKey(owner) && queryKey(node) && owner !== node && isDigest(secret), 'invalid control');
    return route(await hash(encode(purposes.control, networkId, owner, node, secret).buffer), network, 'pair');
}

// Route addresses provide discovery only. Both sides verify the peer's signing key.
export async function queryRoute(network: Network, grant: FillGrant) {
    return route(await hash(encode(purposes.query, grant.signature, grant.id).buffer), network, 'pair');
}

export async function approvalRoute(network: Network, grant: FillGrant, memberNodeSecret: string) {
    check(isDigest(memberNodeSecret), 'missing member pairing');
    return route(await hash(encode(purposes.approve, memberNodeSecret, grant.signature, grant.id).buffer), network, 'pair');
}

const pack = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer;

function unpack(bytes?: ArrayBuffer) {
    check(bytes && bytes.byteLength > 0 && bytes.byteLength < 140000, 'invalid query packet');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    check(JSON.stringify(value) === text, 'noncanonical query packet');
    return value;
}

function command(bytes?: ArrayBuffer): Command {
    const data = unpack(bytes);
    if (data.op === 'authorize') {
        exact(data, ['op', 'grant']);
        Object.freeze(data.grant);
    } else {
        exact(data, ['op', 'id']);
        check(data.op === 'revoke' && isDigest(data.id), 'unexpected operation');
    }
    return Object.freeze(data);
}

// Each hop has a distinct signed purpose. Exactly one application request per connection.
class Request<T> extends FillSession<T> {
    private readonly id = nonce();
    private answered = false;
    private checked = false;

    constructor(endpoint: MeshFillEndpoint, private readonly operation: Purpose,
        private readonly payload: Command | LiveRequest | FillGrant | readonly string[],
        private readonly read: (body?: ArrayBuffer) => T) {
        super(endpoint, 'client', purposes[operation], operation === 'directory');
    }

    protected async ready() {
        await this.sendFrame([this.operation, this.id], pack(this.payload));
    }

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        check(!this.answered && fields.length === 2 && fields[1] === this.id, 'unexpected reply');
        if (this.operation === 'approve' && !this.checked) {
            check(fields[0] === 'check' && !bytes, 'expected authorization check');
            this.checked = true;
            // sendFrame revalidates the live pairing, roster and grant before dispatch.
            return this.sendFrame(['current', this.id]);
        }
        check(fields[0] === 'ok', 'unexpected reply');
        this.answered = true;
        this.finish(this.read(bytes));
    }
}

type Revalidate = () => Promise<void>;
type Reply = (signal: AbortSignal, revalidate: Revalidate, bytes?: ArrayBuffer) => Promise<LiveReply | undefined>;

class Response extends FillSession<void> {
    private received = false;
    private delivery?: Promise<void>;
    private pending?: { id: string; done(): void };
    private confirmed = false;

    constructor(endpoint: MeshFillEndpoint, private readonly operation: Purpose,
        private readonly reply: Reply) {
        super(endpoint, 'provider', purposes[operation], operation === 'directory');
    }

    protected async ready() {}

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const [operation, id] = fields;
        if (this.pending) {
            check(fields.length === 2 && operation === 'current' && this.pending.id === id && !bytes, 'invalid check');
            this.confirmed = true;
            this.pending.done();
            this.pending = undefined;
            return;
        }
        check(!this.received && fields.length === 2 && this.operation === operation && isDigest(id), 'unexpected query');
        this.received = true;
        void this.respond(id, bytes).catch(this.fail);
    }

    private async respond(id: string, bytes?: ArrayBuffer) {
        const revalidate = async () => {
            this.guard();
            check(this.operation === 'approve' && !this.pending && !this.confirmed, 'unexpected check');
            const received = new Promise<void>(resolve => {
                this.pending = { id, done: resolve };
                this.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            await this.sendFrame(['check', id]);
            await received;
            this.guard();
            check(this.confirmed, 'authorization lost');
        };
        const result = await this.reply(this.signal, revalidate, bytes);
        check(this.operation !== 'approve' || this.confirmed, 'missing authorization check');
        this.guard();
        this.delivery = this.sendFrame(['ok', id], result && pack(result));
        await this.delivery;
    }

    protected override eof() {
        check(this.delivery, 'missing response');
        void this.delivery.then(() => this.finish()).catch(this.fail);
    }
}

export function sendControl(endpoint: MeshFillEndpoint, request: Command) {
    return new Request(endpoint, 'control', request, bytes => {
        check(!bytes, 'unexpected control result');
    }).run();
}

export function receiveControl(endpoint: MeshFillEndpoint, handle: (request: Command, signal: AbortSignal) => Promise<void>) {
    return new Response(endpoint, 'control', async (signal, _check, bytes) => {
        await handle(command(bytes), signal);
        return undefined;
    }).run();
}

export function serveRequest(endpoint: MeshFillEndpoint, operation: 'query' | 'approve',
    handle: (request: LiveRequest, signal: AbortSignal, revalidate: Revalidate) => Promise<LiveReply>) {
    return new Response(endpoint, operation, (signal, revalidate, bytes) => handle(unpack(bytes), signal, revalidate)).run();
}

export function forwardRequest(endpoint: MeshFillEndpoint, operation: 'query' | 'approve',
    request: LiveRequest): Promise<LiveReply> {
    return new Request(endpoint, operation, request, unpack).run();
}

// An offer transfers a signed scope only. No control command is valid on this channel.
export function sendOffer(endpoint: MeshFillEndpoint, grant: FillGrant) {
    return new Request(endpoint, 'offer', grant, bytes => {
        check(!bytes, 'unexpected grant receipt');
    }).run();
}

export function receiveOffer(endpoint: MeshFillEndpoint, verify: (input: FillGrant) => Promise<void>) {
    return new Response(endpoint, 'offer', async (_signal, _check, bytes) => {
        await verify(unpack(bytes));
        return undefined;
    }).run();
}

// The private directory advertises only provider keys. It confers no vault
// access. Both hosts must still enforce their local grants on each request.
export function providerKeys(input: unknown, clientKey: string): string[] {
    check(Array.isArray(input) && input.length <= 64, 'invalid directory');
    const keys = [...input];
    check(keys.every(key => queryKey(key) && key !== clientKey) &&
        new Set(keys).size === keys.length, 'invalid provider keys');
    return keys;
}

async function directoryEndpoint(channel: ClientNetwork, local: Identity, link: ConnectLink,
    sender: boolean, signal: AbortSignal): Promise<MeshFillEndpoint> {
    signal.throwIfAborted();
    const { networkId, admission, ownerKey, clientKey, origin, secret } = link;
    const localKey = sender ? ownerKey : clientKey;
    check(local.publicKey === localKey, 'wrong directory identity');
    const seed = await hash(encode(purposes.directory, secret, networkId, ownerKey, clientKey, admission, origin).buffer);
    const address = await route(seed, channel.network, 'pair');
    return { transport: channel.transport, identity: local, peerKey: sender ? clientKey : ownerKey,
        route: address, signal, current: () => !signal.aborted && local.publicKey === localKey };
}

/** Publish a snapshot via the original owner-client pairing only. */
export async function sendDirectDirectory(channel: ClientNetwork, owner: Identity, link: ConnectLink,
    providers: readonly string[], signal: AbortSignal) {
    const paired = checkedLink(link);
    const keys = providerKeys(providers, paired.clientKey);
    const endpoint = await directoryEndpoint(channel, owner, paired, true, signal);
    await new Request(endpoint, 'directory', keys, bytes => {
        check(!bytes, 'unexpected directory response');
    }).run();
}

/** Replace the previously pinned list only after a complete authenticated exchange. */
export async function receiveDirectDirectory(channel: ClientNetwork, profile: ConnectProfile,
    signal: AbortSignal, responding?: () => void): Promise<string[]> {
    signal.throwIfAborted();
    const link = checkedLink(profile.link);
    const endpoint = await directoryEndpoint(channel, await identity(profile.keys), link, false, signal);
    let keys: string[] | undefined;
    await new Response({ ...endpoint, responding }, 'directory', async (_signal, _check, bytes) => {
        keys = providerKeys(unpack(bytes), link.clientKey);
        return undefined;
    }).run();
    signal.throwIfAborted();
    check(keys && endpoint.current(), 'directory interrupted');
    return keys;
}
