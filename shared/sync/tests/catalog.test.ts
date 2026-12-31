import { test, expect, jest, mock } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import { connect } from '@keewebx/p2p/session';
import { maxBytes, type PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../p2p/tests/link';
import { catalog, offerId, ownerTag, validName, type CatalogRoster, type CatalogState, type Offer,
    type VaultReportEvents } from '../src/catalog';

test('catalog offer IDs are stable for one pairing and vault only', async () => {
    const peer = { key: (await me()).publicKey, secret: nonce() };
    const root = nonce();
    const id = await offerId(peer, root);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toBe(root);
    expect(await offerId(peer, root)).toBe(id);
    expect(await offerId(peer, nonce())).not.toBe(id);
    expect(await offerId({ ...peer, secret: nonce() }, root)).not.toBe(id);
});

test('a fresh pairing with the same owner cannot restore old grants or change a copy into an original', async () => {
    const owner = { key: nonce(), secret: nonce() };
    const root = nonce();
    const id = await offerId(owner, root);
    const fingerprint = await ownerTag(owner, id);
    const pairedAgain = { ...owner, secret: nonce() };
    expect(await offerId(pairedAgain, root)).not.toBe(id);
    expect(await ownerTag(pairedAgain, id)).toBe(fingerprint);
    expect(await ownerTag({ ...owner, key: nonce() }, id)).not.toBe(fingerprint);
    expect(await ownerTag(owner, nonce())).not.toBe(fingerprint);
});

test('catalog names allow Unicode and up to 120 characters but reject paths, controls and bidi overrides', () => {
    for (const name of ['A', 'Café 仕事 🔐', 'x'.repeat(120)]) expect(validName(name)).toBe(true);
    for (const name of ['', '   ', 'x'.repeat(121), '../work', 'a\\b', 'a:b', 'a\0b', 'a\nb', 'a\x7fb',
        'a\u202ab', 'a\u202eb', 'a\u2066b', 'a\u2069b']) expect(validName(name)).toBe(false);
});

function kdbx(length = 13) {
    const bytes = new Uint8Array(length);
    bytes.set([0x03, 0xd9, 0xa2, 0x9a, 0x67, 0xfb, 0x4b, 0xb5, 0, 0, 4, 0, 42]);
    return bytes.buffer;
}

function catalogHost(offers: Offer[] = []) {
    const reads: Offer[] = [], copies: { offer: Offer; bytes: ArrayBuffer }[] = [];
    let state: CatalogState = { available: [], ready: false };
    return {
        reads, copies, get state() { return state; },
        current: () => true,
        async list() { return offers; },
        async read(offer: Offer) { reads.push(offer); return kdbx(); },
        changed(value: CatalogState) { state = value; },
        received(offer: Offer, bytes: ArrayBuffer) { copies.push({ offer, bytes }); },
        closed() {}
    };
}

async function catalogs(offers: Offer[] = [{ id: nonce(), name: 'Work' }], pinnedKey?: string) {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const owner = catalogHost(offers), guest = catalogHost();
    const sender = await catalog(wire.transport, a, network, { key: pinnedKey ?? b.publicKey, secret }, owner);
    const receiver = await catalog(wire.transport, b, network, { key: a.publicKey, secret }, guest);
    return { wire, owner, guest, sender, receiver, offer: offers[0] };
}

function reportHost() {
    return {
        ready: mock((_send: Parameters<VaultReportEvents['ready']>[0]) => {}),
        message: mock((_id: string, _payload: ArrayBuffer) => {}),
        closed: mock(() => {})
    };
}

async function reportCatalogs(mode: 'legacy' | 'old' | 'headless' | 'passive' | 'current' = 'current') {
    const wire = link();
    const [a, b] = await Promise.all([me(), me()]);
    const pair = { secret: nonce(), roster: mode === 'legacy' ? undefined : true as const };
    const offer = { id: nonce(), name: 'Work' };
    const owner = catalogHost([offer]), guest = catalogHost();
    const left = reportHost(), right = reportHost();
    const localPolicy = reportHost(), remotePolicy = reportHost();
    const sender = await catalog(wire.transport, a, network, { key: b.publicKey, ...pair }, {
        ...owner, role: 'browser', interactive: true, vaultReports: left, editorPolicies: localPolicy
    });
    const receiver = await catalog(wire.transport, b, network, { key: a.publicKey, ...pair }, {
        ...guest, role: mode === 'headless' ? 'headless' : 'browser', interactive: mode !== 'passive',
        vaultReports: mode === 'old' ? undefined : right, editorPolicies: mode === 'old' ? undefined : remotePolicy
    });
    return { wire, left, right, guest, localPolicy, remotePolicy, offer, sender, receiver, [Symbol.dispose]() { sender.stop(); receiver.stop(); } };
}

test.each(['legacy', 'old', 'headless', 'passive'] as const)(
    'catalog downloads still work without vault reports (%s)', async mode => {
        using peers = await reportCatalogs(mode);
        await peers.wire.handshake();
        expect(peers.left.ready).not.toHaveBeenCalled();
        expect(peers.right.ready).not.toHaveBeenCalled();
        expect(peers.localPolicy.ready).not.toHaveBeenCalled();
        expect(peers.remotePolicy.ready).not.toHaveBeenCalled();
        expect(peers.guest.state.available).toEqual([peers.offer]);
        await peers.receiver.request(peers.guest.state.available[0]);
        await peers.wire.drain();
        expect(peers.guest.copies).toEqual([{ offer: peers.offer, bytes: kdbx() }]);
    });

test('editor policies use a separate bounded stream and close with the interactive session', async () => {
    using peers = await reportCatalogs();
    const { wire, localPolicy, remotePolicy, right, sender, receiver, offer: { id } } = peers;
    expect(localPolicy.ready).not.toHaveBeenCalled();
    await wire.handshake();
    const [send] = localPolicy.ready.mock.calls[0];
    const payload = new ArrayBuffer(32768);
    await expect(send('bad', payload)).rejects.toThrow();
    await expect(send(id, new ArrayBuffer(32769))).rejects.toThrow();
    await send(id, payload);
    await wire.drain();
    expect(remotePolicy.message.mock.calls).toEqual([[id, payload]]);
    expect(right.message).not.toHaveBeenCalled();
    sender.stop();
    receiver.stop();
    expect(localPolicy.closed).toHaveBeenCalledTimes(1);
    expect(remotePolicy.closed).toHaveBeenCalledTimes(1);
    await expect(send(id, payload)).rejects.toThrow('inactive');
});

test('vault reports outlive the initial download, never the negotiated session', async () => {
    using peers = await reportCatalogs();
    const { wire, left, right, guest, sender, receiver, offer: { id } } = peers;
    expect(left.ready).not.toHaveBeenCalled();
    await wire.handshake();
    expect(left.ready).toHaveBeenCalledTimes(1);
    expect(right.ready).toHaveBeenCalledTimes(1);
    const [send] = left.ready.mock.calls[0];
    const payload = new Uint8Array([1, 2, 3]).buffer;
    await send(id, payload);
    await wire.drain();
    expect(right.message).toHaveBeenCalledWith(id, payload);
    expect(guest.copies).toEqual([]);
    await receiver.request(guest.state.available[0]);
    await wire.drain();
    expect(guest.state.available).toEqual([]);
    expect(guest.copies).toHaveLength(1);
    await expect(send('bad', payload)).rejects.toThrow('invalid vault report');
    await expect(send(id, new ArrayBuffer(0))).rejects.toThrow('invalid vault report');
    await expect(send(id, new ArrayBuffer(32769))).rejects.toThrow('invalid vault report');
    const controller = new AbortController();
    const cancelled = send(id, payload, controller.signal);
    controller.abort();
    await cancelled;
    const update = new ArrayBuffer(32 * 1024);
    await send(id, update);
    await wire.drain();
    expect(right.message.mock.calls).toEqual([[id, payload], [id, update]]);
    expect(guest.state.available).toEqual([]);
    sender.stop();
    sender.stop();
    wire.endpoints[1].events.closed();
    receiver.stop();
    expect(left.closed).toHaveBeenCalledTimes(1);
    expect(right.closed).toHaveBeenCalledTimes(1);
    await expect(send(id, payload)).rejects.toThrow('inactive');
});

test.each([true, false])('vault reports validate negotiated support and frame shape on receipt (%s)', async supported => {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const reports = reportHost();
    const host = await catalog(wire.transport, a, network, { key: b.publicKey, secret, roster: true }, {
        ...catalogHost(), role: 'browser', interactive: true, vaultReports: reports
    });
    const peer = connect(wire.transport, await route(secret, network, 'catalog'), b, 'catalog-v1', a.publicKey, {
        interactiveCatalog: true, vaultReports: supported, check() {}, closed() {}, async ready() {}, async message() {}
    });
    try {
        await wire.handshake();
        const fields = ['vault-report-v1', nonce()];
        const payload = new ArrayBuffer(1);
        if (!supported) {
            await peer.send(fields, payload);
            await expect(wire.step()).rejects.toThrow('vault reports unavailable');
        } else {
            for (const [message, bytes] of [[fields], [[fields[0], 'bad'], payload],
                [[...fields, 'extra'], payload], [fields, new ArrayBuffer(32769)]] as const) {
                await peer.send([...message], bytes);
                await expect(wire.step()).rejects.toThrow('invalid vault report');
            }
        }
        expect(reports.message).not.toHaveBeenCalled();
    } finally { host.stop(); await peer.close(); }
});

function rosterHost(value?: string, ownerTransfer?: boolean) {
    return {
        ownerTransfer,
        send: mock(async (_canTransfer: boolean): Promise<string | undefined> => value),
        sent: mock(() => {}),
        receive: mock(async (_message: string, _canTransfer: boolean) => {})
    };
}

async function rosterCatalogs(left: CatalogRoster, right: CatalogRoster, enabled = true) {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const owner = catalogHost([{ id: nonce(), name: 'Work' }]), guest = catalogHost();
    const pair = { secret, roster: enabled ? true as const : undefined };
    const sender = await catalog(wire.transport, a, network, { key: b.publicKey, ...pair }, { ...owner, roster: left });
    const receiver = await catalog(wire.transport, b, network, { key: a.publicKey, ...pair }, { ...guest, roster: right });
    return { wire, owner, guest, sender, receiver };
}

test('both peers exchange roster bytes before listing and wait for the receiver to finish', async () => {
    const left = rosterHost('Laptop 电脑'), right = rosterHost('Phone');
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    right.receive.mockImplementationOnce(async () => { started.resolve(); await release.promise; });
    const { wire, sender, receiver, owner, guest } = await rosterCatalogs(left, right);
    try {
        await sender.refreshRoster();
        expect(left.send).not.toHaveBeenCalled();
        const handshake = wire.handshake();
        await started.promise;
        expect(guest.state.ready).toBe(false);
        expect(guest.state.available).toEqual([]);
        release.resolve();
        await handshake;
        expect(left.receive).toHaveBeenCalledWith('Phone', false);
        expect(right.receive).toHaveBeenCalledWith('Laptop 电脑', false);
        expect(owner.state.ready && guest.state.ready).toBe(true);
        expect(owner.reads).toHaveLength(0);
        expect(guest.copies).toHaveLength(0);
        expect(wire.endpoints).toHaveLength(2);

        const [offer] = guest.state.available;
        left.send.mockResolvedValueOnce('Updated');
        await sender.refreshRoster();
        await receiver.request(offer);
        await wire.drain();
        expect(right.receive).toHaveBeenLastCalledWith('Updated', false);
        expect(guest.copies).toEqual([{ offer, bytes: kdbx() }]);
    } finally { release.resolve(); sender.stop(); receiver.stop(); }
});

test.each([true, false])('roster exchange exposes ownership transfer only after mutual opt-in (%s)', async supported => {
    const left = rosterHost(undefined, true), right = rosterHost('Phone', supported ? true : undefined);
    let revision = 1;
    left.send.mockImplementation(async agreed => (agreed ? 'transfer ' : 'members ') + revision);
    const { wire, sender, receiver, guest } = await rosterCatalogs(left, right);
    try {
        expect(sender.canTransferOwnership).toBe(false);
        expect(receiver.canTransferOwnership).toBe(false);
        await wire.handshake();
        expect(sender.canTransferOwnership).toBe(supported);
        expect(receiver.canTransferOwnership).toBe(supported);
        expect(guest.state.ready).toBe(true);
        expect(left.receive).toHaveBeenCalledWith('Phone', supported);
        expect(right.send).toHaveBeenCalledWith(supported);
        revision++;
        await sender.refreshRoster();
        await sender.refreshRoster();
        expect(wire.queue.map(item => item.frame.slice(3))).toEqual([['roster']]);
        await wire.drain();
        expect(right.receive.mock.calls).toEqual(supported
            ? [['transfer 1', true], ['transfer 2', true]]
            : [['members 1', false], ['members 2', false]]);
    } finally { sender.stop(); receiver.stop(); }
    expect(sender.canTransferOwnership).toBe(false);
    expect(receiver.canTransferOwnership).toBe(false);
});

test('legacy pairings ignore roster providers and still exchange the original catalog', async () => {
    const left = rosterHost('A', true), right = rosterHost('B', true);
    const { wire, sender, receiver, guest } = await rosterCatalogs(left, right, false);
    try {
        await wire.handshake();
        expect(wire.endpoints.some(end => end.events.ownerTransfer)).toBe(false);
        expect(sender.canTransferOwnership || receiver.canTransferOwnership).toBe(false);
        await Promise.all([sender.refreshRoster(), receiver.refreshRoster()]);
        for (const host of [left, right]) {
            expect(host.send).not.toHaveBeenCalled();
            expect(host.receive).not.toHaveBeenCalled();
        }
        expect(guest.state.available).toHaveLength(1);
        expect(wire.queue).toEqual([]);
    } finally { sender.stop(); receiver.stop(); }
});

test('roster refresh serializes reads, coalesces identical snapshots and skips absent data', async () => {
    const left = rosterHost(), right = rosterHost('');
    const { wire, sender, receiver } = await rosterCatalogs(left, right);
    const pending = Promise.withResolvers<string>();
    try {
        await wire.handshake();
        expect(right.receive).not.toHaveBeenCalled();
        expect(left.receive).not.toHaveBeenCalled();
        expect(left.sent).not.toHaveBeenCalled();
        expect(right.sent).not.toHaveBeenCalled();
        left.send.mockReturnValueOnce(pending.promise).mockResolvedValue('B');
        const sends = Promise.all([sender.refreshRoster(), sender.refreshRoster(), sender.refreshRoster()]);
        await Promise.resolve();
        expect(left.send).toHaveBeenCalledTimes(2);
        expect(left.sent).not.toHaveBeenCalled();
        pending.resolve('A');
        await sends;
        expect(left.sent).toHaveBeenCalledTimes(2);
        expect(wire.queue).toHaveLength(2);
        expect(wire.queue.map(item => item.frame.slice(3))).toEqual([['roster'], ['roster']]);
        await wire.drain();
        expect(right.receive.mock.calls).toEqual([['A', false], ['B', false]]);
    } finally { pending.resolve('A'); sender.stop(); receiver.stop(); }
});

test('an unchanged full roster still delivers a separate permission withdrawal within the frame limit', async () => {
    const full = 'é'.repeat(32 * 1024);
    let policy = 'grant';
    const left = Object.assign(rosterHost(full, true), { supplement: () => policy });
    const right = rosterHost('phone', true);
    const { wire, sender, receiver } = await rosterCatalogs(left, right);
    try {
        await wire.handshake();
        policy = 'revoked';
        await sender.refreshRoster();
        await sender.refreshRoster();
        await wire.drain();
        expect(right.receive.mock.calls).toEqual([[full, true], ['grant', true], ['revoked', true]]);
        expect(left.sent).toHaveBeenCalledTimes(1);
        policy = full + 'x';
        await expect(sender.refreshRoster()).rejects.toThrow('roster size');
    } finally { sender.stop(); receiver.stop(); }
});

test('a failed roster dispatch never notifies the host to publish dependent updates', async () => {
    const left = rosterHost('A'), right = rosterHost();
    const { wire, sender, receiver } = await rosterCatalogs(left, right);
    try {
        await wire.handshake();
        expect(left.sent).toHaveBeenCalledTimes(1);
        receiver.stop();
        left.send.mockResolvedValueOnce('B');
        await expect(sender.refreshRoster()).rejects.toThrow('disconnected');
        expect(left.sent).toHaveBeenCalledTimes(1);
    } finally { sender.stop(); receiver.stop(); }
});

test('roster size is bounded in UTF-8 bytes and an invalid local snapshot does not poison later reads', async () => {
    const left = rosterHost(), right = rosterHost();
    const { wire, sender, receiver } = await rosterCatalogs(left, right);
    try {
        await wire.handshake();
        const limit = 'é'.repeat(32 * 1024);
        left.send.mockResolvedValueOnce(limit + 'x').mockResolvedValueOnce(limit);
        await expect(sender.refreshRoster()).rejects.toThrow('roster size');
        expect(wire.queue).toHaveLength(0);
        await sender.refreshRoster();
        expect(wire.queue[0].bytes?.byteLength).toBe(64 * 1024);
        await wire.drain();
        expect(right.receive).toHaveBeenCalledWith(limit, false);
    } finally { sender.stop(); receiver.stop(); }
});

test('closing a catalog during roster preparation cancels pending and queued sends', async () => {
    const left = rosterHost(), right = rosterHost();
    const { wire, sender, receiver } = await rosterCatalogs(left, right);
    const pending = Promise.withResolvers<string>();
    try {
        await wire.handshake();
        left.send.mockReturnValueOnce(pending.promise);
        const first = sender.refreshRoster(), second = sender.refreshRoster();
        await Promise.resolve();
        sender.stop();
        pending.resolve('late');
        await expect(first).rejects.toThrow('inactive');
        await expect(second).rejects.toThrow('inactive');
        expect(left.send).toHaveBeenCalledTimes(2);
        expect(wire.queue).toEqual([]);
    } finally { pending.resolve('late'); sender.stop(); receiver.stop(); }
});

test('catalog versions work without a roster, vaults or ownership transfer, including app-only peers', async () => {
    const wire = link(), secret = nonce();
    const [browser, node] = await Promise.all([me(), me()]);
    const browserVersion = mock(() => {}), nodeVersion = mock(() => {});
    const left = await catalog(wire.transport, browser, network, { key: node.publicKey, secret }, {
        ...catalogHost(), deviceVersion: '0.5.0-beta.8', componentVersion: '0.1.0', versioned: nodeVersion
    });
    const right = await catalog(wire.transport, node, network, { key: browser.publicKey, secret }, {
        ...catalogHost(), deviceVersion: '0.5.0-beta.7', versioned: browserVersion
    });
    try {
        expect(browserVersion).not.toHaveBeenCalled();
        expect(nodeVersion).not.toHaveBeenCalled();
        await wire.handshake();
        expect(browserVersion.mock.calls).toEqual([['0.5.0-beta.8', '0.1.0']]);
        expect(nodeVersion.mock.calls).toEqual([['0.5.0-beta.7', undefined]]);
        expect(left.canTransferOwnership || right.canTransferOwnership).toBe(false);
        expect(wire.queue).toHaveLength(0);
    } finally { left.stop(); right.stop(); }
});

test.each(['enabled', 'legacy'])('catalog negotiates device names without streaming (%s)', async mode => {
    const supported = mode === 'enabled';
    const wire = link(), secret = nonce();
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            return supported ? { ...channel, deviceNames: events.deviceNames } : channel;
        }
    };
    const [browser, node] = await Promise.all([me(), me()]);
    const desktop = catalogHost(), server = catalogHost();
    const browserNames: string[] = [], nodeNames: string[] = [];
    const left = await catalog(transport, browser, network, { key: node.publicKey, secret }, {
        ...desktop, deviceName: 'Old name', named(name) { browserNames.push(name); }
    });
    const right = await catalog(transport, node, network, { key: browser.publicKey, secret }, {
        ...server, deviceName: 'Archive', named(name) { nodeNames.push(name); }
    });
    try {
        await left.rename('Office');
        expect(wire.queue).toEqual([]);
        await wire.handshake();
        expect(desktop.state.ready && server.state.ready).toBe(true);
        expect(left.streaming || right.streaming).toBe(false);
        expect(browserNames).toEqual(supported ? ['Archive'] : []);
        expect(nodeNames).toEqual(supported ? ['Office'] : []);
        await right.rename('Mac mini');
        await wire.drain();
        expect(browserNames).toEqual(supported ? ['Archive', 'Mac mini'] : []);
        expect(desktop.reads.length + server.reads.length).toBe(0);
        left.stop();
        await expect(left.rename('After stop')).rejects.toThrow('inactive');
        expect(wire.queue).toEqual([]);
    } finally { left.stop(); right.stop(); }
});

test('a mislabeled Headless peer gets a single-use copy without negotiating incompatible updates', async () => {
    const wire = link(), secret = nonce();
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            const remote = () => wire.endpoints.find(side => side.events !== events)?.events;
            return {
                ...channel,
                get liveCatalog() { return remote()?.liveCatalog; },
                get interactiveCatalog() { return remote()?.interactiveCatalog; }
            };
        }
    };
    const [browser, node] = await Promise.all([me(), me()]);
    const offer = { id: nonce(), name: 'Work' };
    const owner = catalogHost([offer]), guest = catalogHost();
    const sender = await catalog(transport, browser, network, { key: node.publicKey, secret }, {
        ...owner, interactive: true, role: 'browser'
    });
    const receiver = await catalog(transport, node, network, { key: browser.publicKey, secret }, {
        ...guest, role: 'headless', offered() { throw Error('Unexpected update'); }
    });
    try {
        await wire.handshake();
        expect(wire.endpoints.map(side => [side.events.liveCatalog, side.events.interactiveCatalog]))
            .toEqual([[false, true], [true, false]]);
        expect(sender.streaming || receiver.streaming).toBe(false);
        const [item] = guest.state.available;
        await receiver.request(item);
        await wire.drain();
        expect(guest.copies).toEqual([{ offer, bytes: kdbx() }]);
        await expect(receiver.confirm(item, kdbx())).rejects.toThrow('unexpected copy');
        await expect(sender.refresh(offer.id)).rejects.toThrow('live catalog unavailable');
        expect(wire.queue).toEqual([]);
        expect(wire.endpoints.every(side => !side.closed)).toBe(true);
    } finally { sender.stop(); receiver.stop(); }
});

test('knowing the catalog secret without the pinned key grants no listing', async () => {
    const { wire, owner, guest } = await catalogs(undefined, (await me()).publicKey);
    let listed = false;
    owner.list = async () => { listed = true; return []; };
    await expect(wire.handshake()).rejects.toThrow('peer');
    expect(listed).toBe(false);
    expect(guest.state.ready).toBe(false);
    expect(owner.reads).toEqual([]);
});

test('only a catalog still waiting for its peer may listen through the opposite retry', async () => {
    const { wire, sender, receiver, owner, guest } = await catalogs([]);
    expect(receiver.waitingForPeer).toBe(true);
    wire.endpoints[1].events.negotiating?.();
    expect(receiver.waitingForPeer).toBe(false);
    expect(sender.waitingForPeer).toBe(true);
    expect(guest.state.ready).toBe(false);
    await wire.handshake();
    expect(owner.state.ready && guest.state.ready).toBe(true);
    expect(sender.waitingForPeer).toBe(false);
    expect(receiver.waitingForPeer).toBe(false);
    sender.stop();
    receiver.stop();
});

test('stopping before discovery ends the catalog wait immediately', async () => {
    const { sender, receiver } = await catalogs([]);
    expect(sender.waitingForPeer).toBe(true);
    sender.stop();
    expect(sender.waitingForPeer).toBe(false);
    receiver.stop();
});

test.each([false, true])('a slow direct answer survives early discovery refresh (TURN fallback %s)', async relay => {
    jest.useFakeTimers();
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const owner = catalogHost(), guest = catalogHost();
    const requestRelay = mock(async () => { throw Error('unexpected relay request'); });
    const config = relay ? { ...network, requestRelay } : network;
    const negotiating = mock(() => {});
    const reserveEarlyRefresh = mock(() => true);
    let pending = false;
    const transport: PairTransport = {
        discovery: { cooldownMs: () => 0, reserveEarlyRefresh },
        open(...args) {
            return { ...wire.transport.open(...args), get pendingLocalOffer() { return pending; } };
        }
    };
    const browser = await catalog(transport, a, config, { key: b.publicKey, secret }, {
        ...owner, role: 'browser', recovery: { silentAttempts: 0 }, negotiating
    });
    const node = await catalog(wire.transport, b, config, { key: a.publicKey, secret }, {
        ...guest, role: 'headless', recovery: { silentAttempts: 0 }
    });
    try {
        // The browser has sent its offer. Headless is still collecting its
        // candidates when the browser's first discovery timer fires.
        pending = true;
        const [web, cli] = wire.endpoints;
        cli.events.negotiating?.();
        jest.advanceTimersByTime(5100);
        expect(web.closed).toBe(false);
        expect(browser.waitingForPeer).toBe(true);
        expect(owner.state.ready).toBe(false);
        expect(negotiating).not.toHaveBeenCalled();
        expect(reserveEarlyRefresh).not.toHaveBeenCalled();
        pending = false;
        web.events.negotiating?.();
        await wire.handshake();
        expect(negotiating).toHaveBeenCalledTimes(1);
        expect(owner.state.ready && guest.state.ready).toBe(true);
        jest.advanceTimersByTime(90_000);
        expect(wire.endpoints.every(side => !side.closed)).toBe(true);
        expect(requestRelay).not.toHaveBeenCalled();
    } finally {
        browser.stop();
        node.stop();
        jest.useRealTimers();
    }
});

test('a recent relay does not change a direct-only catalog or report a path before listing', async () => {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const browser = await catalog(wire.transport, a, network, { key: b.publicKey, secret }, {
        ...catalogHost(), role: 'browser', recentRelay: () => true
    });
    try {
        expect(wire.endpoints[0].address).toEqual(await route(secret, network, 'catalog'));
        expect(browser.connectionPath).toBeUndefined();
    } finally { browser.stop(); }
});

test('a recent relay shortens only this catalog negotiation and stays out of discovery', async () => {
    jest.useFakeTimers();
    const wire = link();
    const requestRelay = mock(async () => { throw Error('test relay unavailable'); });
    const config = { ...network, requestRelay };
    const meHere = await me();
    const open = async (recentRelay: () => boolean) =>
        catalog(wire.transport, meHere, config, { key: (await me()).publicKey, secret: nonce() }, {
            ...catalogHost(), role: 'browser', interactive: true, recentRelay
        });
    let valid = true;
    const first = await open(() => true), second = await open(() => valid);
    try {
        jest.advanceTimersByTime(5000);
        expect(requestRelay).not.toHaveBeenCalled();
        valid = false; // Second path expired before discovery completed.
        for (const side of wire.endpoints) {
            expect(side.address.recentRelay).toBeUndefined();
            side.events.negotiating?.();
        }
        jest.advanceTimersByTime(1499);
        expect(requestRelay).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(requestRelay).toHaveBeenCalledTimes(1);
        expect(wire.endpoints.map(side => side.closed)).toEqual([true, false]);
        expect(first.connectionPath).toBeUndefined();
    } finally { first.stop(); second.stop(); jest.useRealTimers(); }
});

test('catalog path is local to the current peer and visible only after its authenticated listing', async () => {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    let path: 'direct' | 'relay' | undefined = 'direct';
    let current = true;
    const transport: PairTransport = {
        open(...args) {
            return { ...wire.transport.open(...args), get connectionPath() { return path; } };
        }
    };
    const browser = await catalog(transport, a, network, { key: b.publicKey, secret }, {
        ...catalogHost(), role: 'browser', current: () => current,
        async list() {
            expect(browser.connectionPath).toBeUndefined();
            return [];
        }
    });
    const node = await catalog(wire.transport, b, network, { key: a.publicKey, secret }, {
        ...catalogHost(), role: 'headless'
    });
    try {
        await wire.handshake();
        expect(browser.connectionPath).toBe('direct');
        expect(node.connectionPath).toBeUndefined();
        path = undefined;
        expect(browser.connectionPath).toBeUndefined();
        path = 'relay';
        expect(browser.connectionPath).toBe('relay');
        current = false;
        expect(browser.connectionPath).toBeUndefined();
        current = true;
        browser.stop();
        expect(browser.connectionPath).toBeUndefined();
        expect(wire.queue).toEqual([]);
    } finally { browser.stop(); node.stop(); }
});

test('catalog heartbeat runs on the existing channel at the selected cadence without a live listing', async () => {
    jest.useFakeTimers();
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const pings = [mock(async () => 3), mock(async () => 5)];
    const transport: PairTransport = {
        open(...args) {
            const ping = pings[wire.endpoints.length];
            return { ...wire.transport.open(...args), ping };
        }
    };
    const browser = await catalog(transport, a, network, { key: b.publicKey, secret }, {
        ...catalogHost(), role: 'browser'
    });
    const node = await catalog(transport, b, network, { key: a.publicKey, secret }, {
        ...catalogHost(), role: 'headless'
    });
    try {
        await wire.handshake();
        expect(browser.streaming || node.streaming).toBe(false);
        jest.advanceTimersByTime(15_000);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(pings[0]).not.toHaveBeenCalled();
        expect(pings[1]).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(10_000);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(pings[0]).toHaveBeenCalledTimes(1);
        expect(pings[1]).toHaveBeenCalledTimes(1);
        browser.pause();
        node.pause();
        jest.advanceTimersByTime(25_000);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(pings[0]).toHaveBeenCalledTimes(1);
        expect(pings[1]).toHaveBeenCalledTimes(1);
        browser.probe();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(pings[0]).toHaveBeenCalledTimes(2);
        expect(pings[1]).toHaveBeenCalledTimes(1);
        expect(wire.queue).toEqual([]);
        expect(wire.endpoints).toHaveLength(2);
        browser.stop();
        node.stop();
        expect(jest.getTimerCount()).toBe(0);
    } finally {
        browser.stop();
        node.stop();
        jest.useRealTimers();
    }
});

test('listing alone sends no bytes and one click gets only the selected encrypted copy', async () => {
    const { wire, owner, guest, receiver, offer } = await catalogs([
        { id: nonce(), name: 'Work' }, { id: nonce(), name: 'Personal' }
    ]);
    await wire.handshake();
    expect(guest.state.ready).toBe(true);
    expect(owner.state.available).toEqual([]);
    expect(owner.reads).toEqual([]);
    expect(guest.copies).toEqual([]);
    const [item] = guest.state.available;
    await expect(receiver.request({ ...item })).rejects.toThrow('stale offer');
    await receiver.request(item);
    expect(guest.state.requested).toBe(item);
    await expect(receiver.request(item)).rejects.toThrow('stale offer');
    await wire.drain();
    expect(owner.reads).toEqual([offer]);
    expect(guest.copies).toEqual([{ offer: item, bytes: kdbx() }]);
    expect(guest.state.requested).toBeUndefined();
    expect(guest.copies[0].offer).toBe(item);
    await receiver.request(item);
    await expect(wire.drain()).rejects.toThrow('not offered');
    expect(owner.reads).toEqual([offer]);
});

test('a request arriving after revocation cannot read the vault', async () => {
    const { wire, owner, guest, receiver } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    owner.current = () => false;
    await expect(wire.drain()).rejects.toThrow('inactive');
    expect(owner.reads).toEqual([]);
    expect(wire.queue).toEqual([]);
});

test('revoking catalog access during a read prevents sending the copy', async () => {
    const { wire, owner, guest, receiver } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    let finish!: (bytes: ArrayBuffer) => void;
    const reading = new Promise<void>(started => {
        owner.read = () => new Promise(resolve => { finish = resolve; started(); });
    });
    const pending = wire.step();
    await reading;
    owner.current = () => false;
    finish(kdbx());
    await expect(pending).rejects.toThrow('inactive');
    expect(wire.queue).toEqual([]);
    expect(guest.copies).toEqual([]);
});

test('canceling a transfer discards a late copy', async () => {
    const { wire, guest, receiver } = await catalogs();
    await wire.handshake();
    await receiver.request(guest.state.available[0]);
    await wire.step();
    receiver.stop();
    await expect(wire.step()).rejects.toThrow('closed');
    expect(guest.copies).toEqual([]);
});

test('invalid, duplicate and oversized local catalogs never become available', async () => {
    const offer = { id: nonce(), name: 'Work' };
    for (const offers of [[{ ...offer, id: 'bad' }], [{ ...offer, name: '../work' }], [offer, { ...offer }],
        Array.from({ length: 129 }, () => ({ ...offer, id: nonce() }))]) {
        const { wire, guest } = await catalogs(offers);
        await expect(wire.handshake()).rejects.toThrow(offers.length > 128 ? 'catalog size' : 'offer');
        expect(guest.state.ready).toBe(false);
    }
});

test('a grant cannot send truncated, malformed or oversized KDBX data', async () => {
    const malformed = kdbx();
    new Uint8Array(malformed)[4] = 0;
    for (const [bytes, error] of [[kdbx().slice(0, 11), 'size'], [malformed, 'KDBX'],
        [kdbx(maxBytes + 1), 'size']] as const) {
        const { wire, owner, guest, receiver } = await catalogs();
        await wire.handshake();
        owner.read = async () => bytes;
        await receiver.request(guest.state.available[0]);
        await expect(wire.drain()).rejects.toThrow(error);
        expect(wire.queue).toEqual([]);
    }
});

// Sign protocol messages that a well-behaved catalog would never send.
async function signedCatalogPeer(roster?: CatalogRoster) {
    const wire = link(), secret = nonce();
    const [a, b] = await Promise.all([me(), me()]);
    const host = catalogHost();
    const client = await catalog(wire.transport, a, network, { key: b.publicKey, secret, roster: roster && true },
        { ...host, roster });
    const peer = connect(wire.transport, await route(secret, network, 'catalog'), b, 'catalog-v1', a.publicKey,
        { check() {}, closed() {}, async ready() {}, async message() {} });
    await wire.handshake();
    async function send(fields: string[], bytes?: ArrayBuffer) {
        await peer.send(fields, bytes);
        await wire.drain();
    }
    return { host, client, send };
}

test('unexpected, malformed, oversized and invalid UTF-8 roster frames never reach the host', async () => {
    const disabled = await signedCatalogPeer();
    const roster = rosterHost();
    const { client, send, host } = await signedCatalogPeer(roster);
    const valid = new TextEncoder().encode('message').buffer;
    try {
        await expect(disabled.send(['roster'], valid)).rejects.toThrow('invalid roster');
        await expect(send(['roster'])).rejects.toThrow('invalid roster');
        await expect(send(['roster', 'extra'], valid)).rejects.toThrow('invalid roster');
        await expect(send(['roster'], new ArrayBuffer(64 * 1024 + 1))).rejects.toThrow('invalid roster');
        await expect(send(['roster'], Uint8Array.of(0xff).buffer)).rejects.toThrow();
        expect(roster.receive).not.toHaveBeenCalled();
        expect(host.state.ready).toBe(false);
        expect(host.copies).toEqual([]);
    } finally { disabled.client.stop(); client.stop(); }
});

test('signed malformed or duplicate listings and premature copies are rejected', async () => {
    const { host, send } = await signedCatalogPeer();
    const id = nonce();
    await expect(send(['copy', id], kdbx())).rejects.toThrow('unsolicited copy');
    await expect(send(['offer', 'bad', 'Work'])).rejects.toThrow('offer');
    await expect(send(['offer', id, '../work'])).rejects.toThrow('offer');
    await send(['offer', id, 'Work']);
    await expect(send(['offer', id, 'Other'])).rejects.toThrow('offer');
    expect(host.state.ready).toBe(false);
    expect(host.copies).toEqual([]);
});

test('a signed peer cannot request an unlisted vault or deliver an unsolicited or malformed copy', async () => {
    const { host, client, send } = await signedCatalogPeer();
    const id = nonce();
    await send(['offer', id, 'Work']);
    await send(['listed']);
    await expect(send(['request', id])).rejects.toThrow('not offered');
    expect(host.reads).toEqual([]);
    await expect(send(['copy', id], kdbx())).rejects.toThrow('unsolicited');
    await client.request(host.state.available[0]);
    await expect(send(['copy', nonce()], kdbx())).rejects.toThrow('unsolicited');
    await expect(send(['copy', id, 'extra'], kdbx())).rejects.toThrow('invalid action');
    await expect(send(['copy', id])).rejects.toThrow('copy');
    await expect(send(['copy', id], new ArrayBuffer(12))).rejects.toThrow('KDBX');
    expect(host.copies).toEqual([]);
});
