import { expect, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import type { PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../p2p/tests/link';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { catalog, type CatalogState, type Offer } from '../src/catalog';

const snapshot = new Uint8Array([3, 0xd9, 0xa2, 0x9a, 0x67, 0xfb, 0x4b, 0xb5, 0, 0, 4, 0, 1]).buffer;

async function fixture(mode: 'web' | 'headless' | 'legacy') {
    const wire = link();
    const dispatch = mock(async () => {});
    const ping = mock(async () => 5);
    const transport: PairTransport = {
        open(...args) {
            const channel = wire.transport.open(...args);
            return {
                ...channel, ping, liveCatalog: true, interactiveCatalog: true,
                async send(frame, bytes, beforeDispatch) {
                    if (frame[3] === 'copy') await dispatch();
                    await beforeDispatch?.();
                    await channel.send(frame, bytes);
                }
            };
        }
    };
    const [browser, peer] = await Promise.all([me(), me()]);
    const work = { id: nonce(), name: 'Work' }, home = { id: nonce(), name: 'Home' };
    const pair = { secret: nonce(), roster: mode === 'legacy' ? undefined : true as const };
    const list = mock(async () => [work, home]);
    const read = mock(async (_offer: Offer) => snapshot);
    const stored = mock((_offer: Offer, _head: string) => {});
    const received = mock((_offer: Offer, _bytes: ArrayBuffer) => {});
    const closed = mock(() => {});
    const updated: Offer[] = [];
    const common = { current: () => true, interactive: mode !== 'headless', closed };
    const sender = await catalog(transport, browser, network, { ...pair, key: peer.publicKey }, {
        ...common, list, read, stored, changed() {}, received() { throw Error('unexpected copy'); }
    });
    let state: CatalogState = { ready: false, available: [] };
    const receiver = await catalog(transport, peer, network, { ...pair, key: browser.publicKey }, {
        ...common, async list() { return []; }, async read() { throw Error('unexpected read'); },
        offered(offer) { updated.push(offer); }, received, changed(value) { state = value; }
    });
    return {
        sender, receiver, wire, work, home, updated, list, read, stored, received, dispatch, closed, ping,
        get state() { return state; },
        [Symbol.dispose]() { sender.stop(); receiver.stop(); }
    };
}

test('a withdrawal racing the initial listing suppresses only that vault', async () => {
    using f = await fixture('web');
    const started = Promise.withResolvers<void>(), paused = Promise.withResolvers<Offer[]>();
    f.list.mockImplementationOnce(() => { started.resolve(); return paused.promise; });
    const handshake = f.wire.handshake();
    await started.promise;
    expect(f.sender.canWithdraw).toBe(true);
    await f.sender.withdraw(f.work.id);
    paused.resolve([f.work, f.home]);
    await handshake;
    expect(f.state.available).toEqual([f.home]);
    await f.receiver.request(f.state.available[0]);
    await f.wire.drain();
    expect(f.read).toHaveBeenCalledWith(f.home);
    expect(f.closed).not.toHaveBeenCalled();
});

test('a late list refresh cannot resurrect a revoked offer or supersede a new grant', async () => {
    using f = await fixture('web');
    await f.wire.handshake();
    await f.sender.withdraw(f.work.id);
    const paused = Promise.withResolvers<Offer[]>();
    f.list.mockImplementationOnce(() => paused.promise);
    const refresh = f.sender.refresh(f.work.id);
    await f.sender.withdraw(f.work.id);
    paused.resolve([f.work]);
    await refresh;
    await f.wire.drain();
    expect(f.state.available).toEqual([f.home]);
    await f.sender.refresh(f.work.id);
    await f.wire.drain();
    expect(f.state.available).toEqual([f.home, f.work]);
});

test.each(['web', 'headless'] as const)('a delayed %s request cannot consume a re-shared vault', async mode => {
    using f = await fixture(mode);
    await f.wire.handshake();
    const [stale] = f.state.available;
    await f.receiver.request(stale);
    await f.sender.withdraw(f.work.id);
    await f.sender.refresh(f.work.id);
    await f.wire.drain();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.state.requested).toBeUndefined();
    const current = mode === 'headless' ? f.updated[0] : f.state.available.at(-1)!;
    expect(current).toEqual(stale);
    expect(current).not.toBe(stale);
    // A node can still have an older selection waiting behind another copy.
    await f.receiver.request(stale);
    expect(f.wire.queue).toHaveLength(0);
    expect(f.state.declined).toBe(true);
    await f.receiver.request(current);
    await f.wire.drain();
    if (mode === 'headless') {
        await f.receiver.confirm(current, snapshot);
        await f.wire.drain();
        expect(f.stored).toHaveBeenCalledTimes(1);
    }
    expect(f.received).toHaveBeenCalledTimes(1);
    expect(f.closed).not.toHaveBeenCalled();
});

test.each(['read', 'dispatch'])('revoking a copy during %s preserves the next transfer and heartbeat', async phase => {
    using f = await fixture('headless');
    await f.wire.handshake();
    const [stale, other] = f.state.available;
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    async function pause() { started.resolve(); await resume.promise; }
    if (phase === 'read') f.read.mockImplementationOnce(async () => { await pause(); return snapshot; });
    else f.dispatch.mockImplementationOnce(pause);
    await f.receiver.request(stale);
    const transfer = f.wire.step();
    await started.promise;
    const withdrawal = f.sender.withdraw(stale.id);
    if (phase === 'dispatch') resume.resolve();
    await Promise.all([transfer, withdrawal]);
    await f.wire.drain();
    expect(f.state.requested).toBeUndefined();
    expect(f.received).not.toHaveBeenCalled();
    expect(f.state.available).toEqual([f.home]);
    f.sender.probe();
    await f.receiver.request(other);
    await f.wire.drain();
    await f.receiver.confirm(other, snapshot);
    await f.wire.drain();
    resume.resolve();
    expect(f.ping).toHaveBeenCalled();
    expect(f.stored).toHaveBeenCalledTimes(1);
    expect(f.stored.mock.calls[0][0]).toEqual(f.home);
    expect(f.received).toHaveBeenCalledTimes(1);
    expect(f.closed).not.toHaveBeenCalled();
    expect(f.wire.endpoints).toHaveLength(2);
});

test('a late receipt for dispatched bytes cannot confirm a new grant with the same id and content', async () => {
    using clock = deadlineClock();
    using f = await fixture('headless');
    await f.wire.handshake();
    const heartbeats = clock.pendingCount;
    const [first] = f.state.available;
    await f.receiver.request(first);
    await f.wire.drain();
    await f.sender.refresh(first.id);
    await f.sender.withdraw(first.id);
    await f.sender.refresh(first.id);
    await f.wire.drain();
    expect(f.updated).toEqual([first]);
    expect(clock.pendingCount).toBe(heartbeats);
    clock.sleep(95_000); // A late receipt can precede the resumed heartbeat.
    expect(f.closed).not.toHaveBeenCalled();
    await f.receiver.confirm(first, snapshot);
    await f.wire.drain();
    expect(f.stored).not.toHaveBeenCalled();
    const [second] = f.updated;
    await f.receiver.request(second);
    await f.wire.drain();
    await f.receiver.confirm(second, snapshot);
    await f.wire.drain();
    expect(f.updated).toHaveLength(1);
    expect(f.stored).toHaveBeenCalledTimes(1);
    expect(f.closed).not.toHaveBeenCalled();
});

test('a withdrawn host read may reject without interrupting a valid transfer on the same channel', async () => {
    using f = await fixture('web');
    await f.wire.handshake();
    const [stale, current] = f.state.available;
    const pending = Promise.withResolvers<ArrayBuffer>(), started = Promise.withResolvers<void>();
    f.read.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    await f.receiver.request(stale);
    const transfer = f.wire.step();
    await started.promise;
    pending.reject(Error('no longer shared'));
    await f.sender.withdraw(stale.id);
    await transfer;
    await f.wire.drain();
    await f.receiver.request(current);
    await f.wire.drain();
    expect(f.received).toHaveBeenCalledTimes(1);
    expect(f.closed).not.toHaveBeenCalled();
});

test('legacy peers keep the original frame shapes and receive no withdrawal', async () => {
    using f = await fixture('legacy');
    await f.wire.handshake();
    expect(f.sender.canWithdraw).toBe(false);
    await expect(f.sender.withdraw(f.work.id)).rejects.toThrow('withdraw unavailable');
    expect(f.wire.queue).toHaveLength(0);
    await f.receiver.request(f.state.available[0]);
    expect(f.wire.queue[0].frame.slice(3)).toEqual(['request', f.work.id]);
    await f.wire.drain();
    expect(f.received).toHaveBeenCalledTimes(1);
});
