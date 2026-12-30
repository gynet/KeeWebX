import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { connect } from '@keewebx/p2p/session';
import type { PairTransport, ChannelEvents, Route } from '@keewebx/p2p/transport';
import { isMeshFillOrigin, requestMeshFill, serveMeshFill, type MeshFillProvider } from '../src/mesh';
import { fillScope, protocol, encodeBody } from '../src/mesh/protocol';

const origin = 'https://login.example.test:8443';
const sample = { username: 'synthetic', password: 'fixture-only 🧪' };
const grant = { current: () => true, read: () => sample };

// Reliable in-memory channels, including the final, potentially delayed dispatch check.
class Link implements PairTransport {
    readonly endpoints: ChannelEvents[] = [];
    readonly sent: string[] = [];
    beforeSend?: (kind: string) => void;
    afterDispatch?: (kind: string) => Promise<void> | void;
    afterDelivery?: (kind: string) => void;
    afterClose?: () => void;
    drop?: string;
    firstClose?: { side: number; lastFrame: string };
    request?: { frame: string[]; payload: Uint8Array | undefined };
    replay?: Link['request'];
    private readonly queues = [Promise.resolve(), Promise.resolve()];
    private readonly closed = new Set<number>();

    open(_route: Route, events: ChannelEvents) {
        const side = this.endpoints.push(events) - 1;
        if (side === 1) {
            const a = nonce(), b = nonce();
            this.enqueue(0, e => e.connected(a, b));
            this.enqueue(1, e => e.connected(b, a));
        }
        return {
            send: async (frame: string[], bytes?: Uint8Array, authorize?: () => Promise<void>) => {
                const kind = frame[3] === protocol ? frame[4] : frame[0];
                this.beforeSend?.(kind);
                await authorize?.();
                if (this.closed.size) throw Error('closed');
                this.sent.push(kind);
                if (kind === this.drop) return;
                let packet: NonNullable<Link['request']> = { frame: frame.slice(), payload: bytes?.slice() };
                if (kind === 'request') {
                    this.request = packet;
                    if (this.replay) packet = this.replay;
                }
                this.enqueue(1 - side, async e => {
                    await e.message(packet.frame, packet.payload);
                    this.afterDelivery?.(kind);
                });
                await this.afterDispatch?.(kind);
            },
            close: async () => {
                this.firstClose ??= { side, lastFrame: this.sent[this.sent.length - 1] };
                this.closed.add(side);
                this.enqueue(1 - side, async e => { e.closed(); this.afterClose?.(); });
            }
        };
    }

    private enqueue(side: number, task: (e: ChannelEvents) => Promise<void>) {
        this.queues[side] = this.queues[side].then(async () => {
            if (!this.closed.has(side)) await task(this.endpoints[side]);
        }).catch(() => this.endpoints.forEach(e => e.closed()));
    }
}

async function pair() {
    const [alice, bob] = await Promise.all([generateIdentity().then(identity), generateIdentity().then(identity)]);
    const route = { room: nonce(), secret: nonce(), relays: [], stun: [] };
    const transport = new Link();
    const common = { transport, route, current: () => true, timeoutMs: 2000 };
    const client = { ...common, origin, identity: alice, peerKey: bob.publicKey };
    const provider: MeshFillProvider = {
        ...common, identity: bob, peerKey: alice.publicKey,
        allowOrigin: value => value === origin, approve: async () => grant
    };
    const scope = fillScope(alice.publicKey, bob.publicKey);
    return { client, provider, scope, transport };
}

test('accepts canonical HTTPS origins only, including exact non-default ports', () => {
    for (const value of [origin, 'https://example.test', 'https://xn--bcher-kva.test']) {
        expect(isMeshFillOrigin(value)).toBe(true);
    }
    for (const value of [null, {}, 'http://example.test', 'file:///', 'blob:https://example.test/id', 'null',
        'https://user@example.test', 'https://EXAMPLE.test', 'https://example.test:443', 'https://example.test.',
        origin + '/', origin + '/login', origin + '?q', origin + '#f', origin + '\n']) {
        expect(isMeshFillOrigin(value)).toBe(false);
    }
});

test('one authorized request, one credential, no Mesh membership features', async () => {
    const { client, provider, transport } = await pair();
    let reads = 0;
    provider.approve = async request => {
        expect(request.origin).toBe(origin);
        expect(request.peerKey).toBe(client.identity.publicKey);
        expect(Object.isFrozen(request)).toBe(true);
        return { ...grant, read() { reads++; return sample; } };
    };
    expect(await Promise.all([requestMeshFill(client), serveMeshFill(provider)])).toEqual([sample, 'sent']);
    expect(reads).toBe(1);
    expect(transport.sent.slice(4)).toEqual(['request', 'fill', 'ack', 'done']);
    expect(transport.firstClose).toEqual({ side: 0, lastFrame: 'done' });
    for (const e of transport.endpoints) {
        expect([e.liveCatalog, e.interactiveCatalog, e.offlineVaults, e.vaultReports,
            e.ownerTransfer, e.editorPolicies, e.revisionOrigin, e.deviceNames].some(Boolean)).toBe(false);
    }
});

test('origin mismatch and user rejection both deny without disclosing any matches', async () => {
    for (const site of ['https://login.example.test', 'https://other.login.example.test:8443', origin]) {
        const { client, provider, transport } = await pair();
        let prompts = 0;
        provider.approve = async () => { prompts++; return null; };
        expect(await Promise.all([requestMeshFill({ ...client, origin: site }), serveMeshFill(provider)]))
            .toEqual([null, 'denied']);
        expect(prompts).toBe(site === origin ? 1 : 0);
        expect(transport.sent).not.toContain('fill');
    }
});

test('invalid origins, empty or self pins, and stale grants never open a channel', async () => {
    const { client, provider, transport } = await pair();
    await expect(requestMeshFill({ ...client, origin: origin + '/path' })).rejects.toThrow();
    await expect(requestMeshFill({ ...client, peerKey: '' })).rejects.toThrow();
    await expect(serveMeshFill({ ...provider, peerKey: provider.identity.publicKey })).rejects.toThrow();
    await expect(serveMeshFill({ ...provider, current: () => false })).rejects.toThrow();
    expect(transport.endpoints).toHaveLength(0);
});

test('wrong pinned key or session purpose cannot trigger an approval', async () => {
    for (const wrongKey of [true, false]) {
        const { client, provider, transport, scope } = await pair();
        let prompted = false;
        provider.approve = async () => { prompted = true; return grant; };
        if (wrongKey) provider.peerKey = (await identity(await generateIdentity())).publicKey;
        const result = serveMeshFill(provider);
        const session = connect(transport, client.route, client.identity, wrongKey ? scope : 'sync',
            client.peerKey, { check() {}, async ready() {}, async message() {}, closed() {} });
        await expect(result).rejects.toThrow();
        expect(prompted).toBe(false);
        await session.close();
    }
});

test('rechecks unlock, site policy, and the approved entry at final dispatch', async () => {
    for (const gate of ['unlock', 'site', 'entry']) {
        const { client, provider, transport } = await pair();
        let revoked = false;
        provider.current = () => gate !== 'unlock' || !revoked;
        provider.allowOrigin = () => gate !== 'site' || !revoked;
        provider.approve = async () => ({ ...grant, current: () => gate !== 'entry' || !revoked });
        transport.beforeSend = kind => { if (kind === 'fill') revoked = true; };
        const results = await Promise.allSettled([serveMeshFill(provider), requestMeshFill(client)]);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(transport.sent).not.toContain('fill');
    }
});

test('abort and expiry invalidate an outstanding prompt, including late approvals', async () => {
    for (const cancel of [true, false]) {
        const { client, provider, transport } = await pair();
        const controller = new AbortController();
        let read = false, aborted = false;
        provider.signal = controller.signal;
        provider.timeoutMs = 500;
        provider.approve = async (_, signal) => {
            await new Promise<void>(resolve => {
                signal.addEventListener('abort', () => { aborted = true; resolve(); });
                if (cancel) controller.abort();
            });
            return { ...grant, read() { read = true; return sample; } };
        };
        const results = await Promise.allSettled([serveMeshFill(provider), requestMeshFill(client)]);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(aborted).toBe(true);
        expect(read).toBe(false);
        expect(transport.sent).not.toContain('fill');
    }
});

test('extra fields and provider errors are never sent to the client or exposed in errors', async () => {
    for (const fail of [false, true]) {
        const { client, provider, transport } = await pair();
        provider.approve = async () => ({ ...grant, read() {
            if (fail) throw Error('synthetic-sensitive-data');
            return { ...sample, notes: 'synthetic-sensitive-data' };
        } });
        const results = await Promise.allSettled([serveMeshFill(provider), requestMeshFill(client)]);
        for (const result of results) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected') expect(String(result.reason)).not.toContain('synthetic-sensitive-data');
        }
        expect(transport.sent).not.toContain('fill');
    }
});

test('malformed requests, duplicates, and signed ACKs before approval fail closed', async () => {
    for (const kind of ['catalog', 'backup', 'list', 'fields', 'bad-site', 'duplicate', 'early-ack']) {
        const { client, provider, transport, scope } = await pair();
        let attempts = 0;
        provider.approve = async (_, signal) => {
            attempts++;
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
            return grant;
        };
        const result = serveMeshFill(provider);
        const session = connect(transport, client.route, client.identity, scope, client.peerKey, {
            check() {}, closed() {}, async message() {},
            async ready() {
                const id = nonce();
                const operation = ['fields', 'bad-site', 'duplicate', 'early-ack'].includes(kind) ? 'request' : kind;
                const body = kind === 'fields' ? [origin, 'otp'] : [kind === 'bad-site' ? origin + '/' : origin];
                await session.send([protocol, operation, id], encodeBody(body));
                if (kind === 'duplicate') await session.send([protocol, operation, id], encodeBody(body));
                if (kind === 'early-ack') await session.send([protocol, 'ack', id]);
            }
        });
        await expect(result).rejects.toThrow();
        expect(attempts).toBe(kind === 'duplicate' || kind === 'early-ack' ? 1 : 0);
        expect(transport.sent).not.toContain('fill');
        expect(transport.sent).not.toContain('done');
        await session.close();
    }
});

test('client rejects mismatched id, origin, unknown fields, and stale document', async () => {
    for (const kind of ['id', 'origin', 'extra', 'stale']) {
        const { client, provider, transport, scope } = await pair();
        let current = true;
        const response = requestMeshFill({ ...client, current: () => current });
        const session = connect(transport, provider.route, provider.identity, scope, provider.peerKey, {
            check() {}, async ready() {}, closed() {},
            async message([, , id]) {
                const body = [kind === 'origin' ? 'https://other.test' : origin, sample.username, sample.password];
                if (kind === 'extra') body.push('otp');
                if (kind === 'stale') current = false;
                await session.send([protocol, 'fill', kind === 'id' ? nonce() : id], encodeBody(body));
            }
        });
        await expect(response).rejects.toThrow();
        expect(transport.sent).not.toContain('ack');
        await session.close();
    }
});

test('a signed request cannot be replayed on a new session with the same keys and room', async () => {
    const { client, provider, transport } = await pair();
    expect(await Promise.all([requestMeshFill(client), serveMeshFill(provider)])).toEqual([sample, 'sent']);
    const next = new Link();
    next.replay = transport.request;
    expect(next.replay).toBeDefined();
    let prompted = false;
    const results = await Promise.allSettled([
        serveMeshFill({ ...provider, transport: next, approve: async () => { prompted = true; return grant; } }),
        requestMeshFill({ ...client, transport: next })
    ]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(prompted).toBe(false);
    expect(next.sent).not.toContain('fill');
});

test('provider invalidation while deciding blocks even the local read', async () => {
    const { client, provider, transport } = await pair();
    let current = true, read = false;
    provider.current = () => current;
    provider.approve = async () => {
        current = false;
        return { ...grant, read() { read = true; return sample; } };
    };
    const results = await Promise.allSettled([serveMeshFill(provider), requestMeshFill(client)]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(read).toBe(false);
    expect(transport.sent).not.toContain('fill');
});

test('an ACK lost before delivery cannot confirm a receipt or release a fill on bare EOF', async () => {
    const { client, provider, transport } = await pair();
    transport.drop = 'ack';
    provider.timeoutMs = 750;
    const results = await Promise.allSettled([serveMeshFill(provider), requestMeshFill(client)]);
    expect(transport.sent.slice(4)).toEqual(['request', 'fill', 'ack']);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
});

test('a verified ACK can arrive before the response send settles, but cannot mask a failed send', async () => {
    for (const kind of ['fill', 'denied', 'failed', 'slow-done']) {
        const { client, provider, transport } = await pair();
        if (kind === 'denied') provider.approve = async () => null;
        let release!: () => void;
        const ackDelivered = new Promise<void>(resolve => { release = resolve; });
        const closed = new Promise<void>(resolve => { transport.afterClose = resolve; });
        let earlyAck = false, settled = false;
        transport.afterDispatch = async operation => {
            if (operation === 'done' && kind === 'slow-done') return closed;
            if (operation !== 'fill' && operation !== 'denied') return;
            await ackDelivered;
            settled = true;
            if (kind === 'failed') throw Error('send failed');
        };
        transport.afterDelivery = operation => {
            if (operation !== 'ack') return;
            earlyAck = !settled && !transport.sent.includes('done');
            release();
        };
        const results = await Promise.allSettled([requestMeshFill(client), serveMeshFill(provider)]);
        expect(earlyAck).toBe(true);
        if (kind === 'failed') {
            expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
            expect(transport.sent).not.toContain('done');
        } else {
            expect(results).toEqual([
                { status: 'fulfilled', value: kind === 'denied' ? null : sample },
                { status: 'fulfilled', value: kind === 'denied' ? 'denied' : 'sent' }
            ]);
            expect(transport.sent.slice(4)).toEqual(['request', kind === 'denied' ? 'denied' : 'fill', 'ack', 'done']);
        }
    }
});

test('a second signed ACK while delivery is pending invalidates the exchange', async () => {
    const { client, provider, transport, scope } = await pair();
    const result = serveMeshFill(provider);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    transport.afterDispatch = kind => kind === 'fill' ? pending : undefined;
    let receipts = 0;
    transport.afterDelivery = kind => { if (kind === 'ack' && ++receipts === 2) release(); };
    const session = connect(transport, client.route, client.identity, scope, client.peerKey, {
        check() {}, closed() {},
        async ready() {
            await session.send([protocol, 'request', nonce()], encodeBody([origin]));
        },
        async message([, , id]) {
            await session.send([protocol, 'ack', id]);
            await session.send([protocol, 'ack', id]);
        }
    });
    try {
        await expect(result).rejects.toThrow();
        expect(transport.sent.slice(4)).toEqual(['request', 'fill', 'ack', 'ack']);
    } finally {
        release();
        await session.close();
    }
});

test('a verified ACK is not sufficient if a permission changes before final release', async () => {
    for (const gate of ['unlock', 'site', 'revision', 'navigation']) {
        const { client, provider, transport } = await pair();
        const controller = new AbortController();
        let revoked = false;
        provider.current = () => gate !== 'unlock' || !revoked;
        provider.allowOrigin = () => gate !== 'site' || !revoked;
        provider.approve = async () => ({ ...grant, current: () => gate !== 'revision' || !revoked });
        transport.beforeSend = kind => {
            if (kind !== 'done') return;
            revoked = true;
            if (gate === 'navigation') controller.abort();
        };
        const results = await Promise.allSettled([
            serveMeshFill(provider), requestMeshFill({ ...client, signal: controller.signal })
        ]);
        expect(transport.sent.slice(4)).toEqual(['request', 'fill', 'ack']);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    }
});

test('after receiving values the client still requires a matching signed completion', async () => {
    for (const kind of ['wrong-id', 'extra', 'duplicate', 'error']) {
        const { client, provider, transport, scope } = await pair();
        const response = requestMeshFill(client);
        const session = connect(transport, provider.route, provider.identity, scope, provider.peerKey, {
            check() {}, async ready() {}, closed() {},
            async message([, operation, id]) {
                if (operation === 'request') {
                    await session.send([protocol, 'fill', id], encodeBody([origin, sample.username, sample.password]));
                } else if (kind === 'error') {
                    transport.endpoints[0].closed(Error('transport interrupted'));
                } else {
                    await session.send([protocol, kind === 'duplicate' ? 'fill' : 'done', kind === 'wrong-id' ? nonce() : id],
                        kind === 'extra' ? encodeBody(['extra']) : undefined);
                }
            }
        });
        await expect(response).rejects.toThrow();
        expect(transport.sent).toContain('ack');
        await session.close();
    }
});
