import { expect, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import { connect } from '@keewebx/p2p/session';
import { link, me, network } from '../../p2p/tests/link';
import { catalog, type CatalogState, type OfflineEvents, type OfflineSend, type PeerRole } from '../src/catalog';

function endpoint(role: PeerRole, initial?: string[]) {
    const order: string[] = [];
    const messages: { fields: string[]; bytes?: ArrayBuffer }[] = [];
    let state: CatalogState = { ready: false, available: [] };
    let send: OfflineSend | undefined;
    const closed = mock(() => {});
    const offline: OfflineEvents = {
        ready(dispatch) {
            order.push('ready');
            send = dispatch;
            if (initial) void dispatch(initial);
        },
        async message(fields, bytes) { messages.push({ fields, bytes }); },
        closed
    };
    const events = {
        role, offline, current: () => true,
        roster: {
            async send() { order.push('roster'); return role; },
            async receive() { order.push('received roster'); }
        },
        async list() { order.push('list'); return []; },
        async read() { throw Error('unexpected vault read'); },
        changed(next: CatalogState) { state = next; },
        received() { throw Error('unexpected copy'); },
        closed: mock(() => {})
    };
    return { events, messages, order, get send() { return send; }, get state() { return state; } };
}

async function pair(options: { legacy?: boolean; oldNode?: boolean; interactive?: boolean; remote?: PeerRole } = {}) {
    const wire = link();
    const [a, b] = await Promise.all([me(), me()]);
    const pairing = { secret: nonce(), ...(!options.legacy && { roster: true as const }) };
    const browser = endpoint('browser', ['listed']);
    const node = endpoint(options.remote ?? 'headless', ['roster']);
    const first = await catalog(wire.transport, a, network, { ...pairing, key: b.publicKey },
        { ...browser.events, interactive: options.interactive });
    const second = await catalog(wire.transport, b, network, { ...pairing, key: a.publicKey },
        { ...node.events, offline: options.oldNode ? undefined : node.events.offline });
    return { wire, browser, node, first, second, [Symbol.dispose]() { first.stop(); second.stop(); } };
}

test('a proven link opens the offline namespace before the roster and keeps both directions independent', async () => {
    using peers = await pair();
    const { wire, browser, node } = peers;
    expect(browser.send).toBeUndefined();
    expect(node.send).toBeUndefined();
    await wire.handshake();
    for (const side of [browser, node]) {
        expect(side.order).toEqual(['ready', 'roster', 'list', 'received roster']);
        expect(side.state).toEqual({ ready: true, available: [], requested: undefined, declined: false });
    }
    expect(browser.messages[0].fields).toEqual(['roster']);
    expect(node.messages[0].fields).toEqual(['listed']);
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const fields = ['offer', 'a', 'b', 'c', 'd', 'e'];
    await browser.send!(fields, bytes);
    await node.send!(['stored', 'one']);
    await wire.drain();
    expect(node.messages[1]).toEqual({ fields, bytes });
    expect(browser.messages[1].fields).toEqual(['stored', 'one']);
    expect(node.state.available).toEqual([]);
});

test.each([{ oldNode: true }, { legacy: true }, { interactive: true }, { remote: 'browser' as const }])(
    'an unsupported peer leaves the original catalog active (%j)', async options => {
        using peers = await pair(options);
        await peers.wire.handshake();
        for (const side of [peers.browser, peers.node]) {
            expect(side.send).toBeUndefined();
            expect(side.state.ready).toBe(true);
            expect(side.messages).toEqual([]);
        }
    });

test('invalid and cancelled messages do not consume a frame or interrupt later sends', async () => {
    using peers = await pair();
    const { browser, node, wire } = peers;
    await wire.handshake();
    const send = browser.send!;
    for (const fields of [[], Array(7).fill('x'), Array<string>(2), ['x'.repeat(161)], [1] as unknown as string[]]) {
        await expect(send(fields)).rejects.toThrow('invalid offline message');
    }
    await expect(send(['item'], new ArrayBuffer(0))).rejects.toThrow('invalid offline payload');
    await send(['discard'], undefined, AbortSignal.abort());
    await send(['kept']);
    await wire.drain();
    expect(node.messages.map(item => item.fields)).toEqual([['listed'], ['kept']]);
});

test('local stop and remote disconnect release each negotiated endpoint exactly once', async () => {
    using peers = await pair();
    const { browser, node, wire, first, second } = peers;
    await wire.handshake();
    first.stop();
    first.stop();
    wire.endpoints[1].events.closed();
    second.stop();
    for (const side of [browser, node]) {
        expect(side.events.offline.closed).toHaveBeenCalledTimes(1);
        await expect(side.send!(['stale'])).rejects.toThrow('inactive');
    }
    expect(browser.events.closed).not.toHaveBeenCalled();
    expect(node.events.closed).toHaveBeenCalledTimes(1);
});

test('a peer without the capability cannot inject offline frames into an established catalog', async () => {
    const wire = link();
    const [a, b] = await Promise.all([me(), me()]);
    const secret = nonce();
    const browser = endpoint('browser');
    const host = await catalog(wire.transport, a, network, { key: b.publicKey, secret, roster: true }, browser.events);
    const peer = connect(wire.transport, await route(secret, network, 'catalog'), b, 'catalog-v1', a.publicKey, {
        check() {}, closed() {}, async ready() {}, async message() {}
    });
    try {
        await wire.handshake();
        await peer.send(['offline-v1', 'listed']);
        await expect(wire.step()).rejects.toThrow('offline vaults unavailable');
        expect(browser.messages).toEqual([]);
    } finally { host.stop(); await peer.close(); }
});
