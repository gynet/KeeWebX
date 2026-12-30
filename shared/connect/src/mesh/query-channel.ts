import { check, encode, hash, isDigest, nonce } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import type { Network } from '@keewebx/p2p/transport';
import { FillSession, type MeshFillEndpoint } from './session';
import { exact, queryKey, type FillGrant } from './delegation';
import type { LiveRequest, LiveReply } from './live-box';

const purposes = {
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

    constructor(endpoint: MeshFillEndpoint, private readonly operation: Purpose,
        private readonly payload: Command | LiveRequest, private readonly read: (body?: ArrayBuffer) => T) {
        super(endpoint, 'client', purposes[operation]);
    }

    protected async ready() {
        await this.sendFrame([this.operation, this.id], pack(this.payload));
    }

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        check(!this.answered && fields.length === 2 && fields[0] === 'ok' && fields[1] === this.id, 'unexpected reply');
        this.answered = true;
        this.finish(this.read(bytes));
    }
}

type Reply = (signal: AbortSignal, bytes?: ArrayBuffer) => Promise<LiveReply | undefined>;

class Response extends FillSession<void> {
    private received = false;
    private delivery?: Promise<void>;

    constructor(endpoint: MeshFillEndpoint, private readonly operation: Purpose,
        private readonly reply: Reply) {
        super(endpoint, 'provider', purposes[operation]);
    }

    protected async ready() {}

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const [operation, id] = fields;
        check(!this.received && fields.length === 2 && this.operation === operation && isDigest(id), 'unexpected query');
        this.received = true;
        void this.respond(id, bytes).catch(this.fail);
    }

    private async respond(id: string, bytes?: ArrayBuffer) {
        const result = await this.reply(this.signal, bytes);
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
    return new Response(endpoint, 'control', async (signal, bytes) => {
        await handle(command(bytes), signal);
        return undefined;
    }).run();
}

export function serveRequest(endpoint: MeshFillEndpoint, operation: 'query' | 'approve',
    handle: (request: LiveRequest, signal: AbortSignal) => Promise<LiveReply>) {
    return new Response(endpoint, operation, (signal, bytes) => handle(unpack(bytes), signal)).run();
}

export function forwardRequest(endpoint: MeshFillEndpoint, operation: 'query' | 'approve',
    request: LiveRequest): Promise<LiveReply> {
    return new Request(endpoint, operation, request, unpack).run();
}
