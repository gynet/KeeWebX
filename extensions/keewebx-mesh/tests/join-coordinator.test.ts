import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { nonce, type Identity } from '@keewebx/crypto';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { me, network } from '../../../shared/p2p/tests/link';
import type { runJoinChannel } from '../join-channel';
import type { JoinEntry } from '../join-request';

type Channel = Parameters<typeof runJoinChannel>[0];
type Lease = () => boolean;
const [owner, member, applicant] = await Promise.all([me(), me(), me()]);
const browser = { hidden: false };
const connection = { onLine: true };
for (const [key, value] of [['document', browser], ['navigator', connection]] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    afterAll(() => {
        if (original) Object.defineProperty(globalThis, key, original);
        else Reflect.deleteProperty(globalThis, key);
    });
}

function entry(role: JoinEntry['role'], status: JoinEntry['status'] = 'pending'): JoinEntry {
    return {
        role, status,
        request: {
            networkId: nonce(), ownerKey: owner.publicKey, inviterKey: member.publicKey,
            applicantKey: applicant.publicKey, applicantName: 'Phone', secret: nonce(), expiresAt: Date.now() + 120_000
        }
    };
}

let rows: JoinEntry[];
let local: Identity;
const changes = new EventTarget();
const read = mock(async () => structuredClone(rows));
const decide = mock(async (_entry: JoinEntry, _approve: boolean, _current: Lease) => {});
const cancel = mock(async (_entry: JoinEntry, _current: Lease) => {});
const admit = mock(async (_entry: JoinEntry, _current: Lease) => nonce());
const receive = mock(async (_entry: JoinEntry, _result: unknown, _current: Lease) => {});
const delivered = mock(async (_entry: JoinEntry, _current: Lease) => {});
const identity = mock(async () => local);
mock.module('../join-store', () => ({
    readJoinEntries: read, decideJoin: decide, cancelJoin: cancel,
    admitApplicant: admit, receiveDecision: receive, deliveredJoin: delivered,
    watchJoinRequests(listener: () => void) {
        changes.addEventListener('change', listener);
        return () => changes.removeEventListener('change', listener);
    }
}));
mock.module('../store', () => ({ deviceIdentity: identity }));
mock.module('../device-name', () => ({ selfName: () => 'My device' }));

// Hold each exchange until the test explicitly sends the final receipt,
// interrupts the link or cancels its lease. No real discovery is opened.
const channels: { options: Channel; end(): void; interrupt(): void }[] = [];
mock.module('../join-channel', () => ({
    runJoinChannel(options: Channel) {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        const interrupt = () => reject(Error('interrupted'));
        channels.push({ options, end: resolve, interrupt });
        options.signal.addEventListener('abort', interrupt, { once: true });
        return promise;
    }
}));
const { JoinCoordinator } = await import('../join-coordinator');

const host = {
    transport: () => ({ open(): never { throw Error('unexpected network'); } }),
    network: () => network,
    enabled: mock(() => true),
    connected: mock((_key: string) => false),
    changed: mock(() => {}),
    broadcast: mock(() => {}),
    installed: mock((_key: string) => {})
};
let coordinator: InstanceType<typeof JoinCoordinator>;
const settle = () => Bun.sleep(0);
async function tick() {
    coordinator.tick();
    await settle();
}
beforeEach(() => {
    browser.hidden = false;
    connection.onLine = true;
    for (const spy of [read, decide, cancel, admit, receive, delivered, identity,
        host.enabled, host.connected, host.changed, host.broadcast, host.installed]) spy.mockClear();
    channels.length = 0;
    rows = [];
    local = owner;
    coordinator = new JoinCoordinator(host);
});
afterEach(async () => {
    coordinator.reset();
    await settle();
});

test('first load, local change notifications and subscription cleanup do not open discovery for an inviter', async () => {
    local = member;
    rows = [entry('inviter')];
    const stop = coordinator.watch();
    expect(coordinator.ready).toBe(false);
    await tick();
    expect(coordinator.ready).toBe(true);
    expect(coordinator.entries).toEqual(rows);
    rows[0].status = 'delivered';
    changes.dispatchEvent(new Event('change'));
    await settle();
    expect(host.broadcast).toHaveBeenCalledTimes(1);
    expect(coordinator.entries[0].status).toBe('delivered');
    stop();
    changes.dispatchEvent(new Event('change'));
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(identity).not.toHaveBeenCalled();
});

test('a slow earlier read cannot replace a newer decision or the next session', async () => {
    const first = Promise.withResolvers<JoinEntry[]>();
    read.mockImplementationOnce(() => first.promise);
    const older = coordinator.reload();
    rows = [entry('owner', 'declined')];
    await coordinator.reload();
    first.resolve([entry('owner', 'approved')]);
    await older;
    expect(coordinator.entries).toEqual(rows);
    expect(host.changed).toHaveBeenCalledTimes(1);
    const last = Promise.withResolvers<JoinEntry[]>();
    read.mockImplementationOnce(() => last.promise);
    const stale = coordinator.reload();
    coordinator.reset();
    last.reject(Error('previous session'));
    await stale;
    expect(coordinator.failed).toBe(false);
    expect(coordinator.ready).toBe(false);
    expect(coordinator.entries).toEqual([]);
});

test('a stalled read times out, backs off and cannot overwrite the recovered queue', async () => {
    using clock = deadlineClock();
    const first = Promise.withResolvers<JoinEntry[]>();
    read.mockImplementationOnce(() => first.promise);
    await tick();
    clock.advance(4999);
    await tick();
    expect(coordinator.failed).toBe(false);
    clock.advance(1);
    await settle();
    expect(coordinator.failed).toBe(true);
    clock.advance(4999);
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
    rows = [entry('owner')];
    clock.advance(1);
    await tick();
    expect(coordinator.failed).toBe(false);
    expect(coordinator.ready).toBe(true);
    first.resolve([entry('owner', 'approved')]);
    await settle();
    expect(coordinator.entries).toEqual(rows);
    expect(clock.pendingCount).toBe(0);
});

test('a failed refresh cannot start discovery using an earlier approval', async () => {
    using clock = deadlineClock();
    rows = [entry('owner', 'approved')];
    await coordinator.reload();
    read.mockImplementationOnce(async () => { throw Error('storage unavailable'); });
    await coordinator.reload();
    expect(coordinator.failed).toBe(true);
    await tick();
    expect(channels).toHaveLength(0);
    rows = [];
    clock.advance(5000);
    await tick();
    expect(coordinator.entries).toEqual([]);
    expect(coordinator.failed).toBe(false);
});

test.each(['approve', 'decline'])('an owner contacts only the applicant after deciding to %s', async decision => {
    const approve = decision === 'approve';
    const pending = entry('owner');
    rows = [pending];
    await coordinator.reload();
    await tick();
    expect(channels).toHaveLength(0);
    decide.mockImplementationOnce(async () => { rows = [{ ...pending, status: approve ? 'approved' : 'declined' }]; });
    await coordinator.decide(pending, approve);
    await settle();
    expect(decide).toHaveBeenCalledWith(pending, approve, expect.any(Function));
    expect(channels).toHaveLength(1);
    const { options, end } = channels[0];
    expect(options.identity.publicKey).toBe(pending.request.ownerKey);
    expect(options.request).toEqual(pending.request);
    expect(options.owner?.approve).toBe(approve);
    expect(options.receive).toBeUndefined();
    expect(admit).not.toHaveBeenCalled();
    if (approve) {
        await options.owner!.commit();
        expect(host.installed).toHaveBeenCalledWith(applicant.publicKey);
    } else expect(host.installed).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    end();
    await settle();
    expect(delivered).toHaveBeenCalledWith(rows[0], expect.any(Function));
});

test.each(['approved', 'declined'])('only the owner can be installed on the applicant (%s)', async status => {
    const approved = status === 'approved';
    local = applicant;
    rows = [entry('applicant')];
    await coordinator.reload();
    await tick();
    const { options } = channels[0];
    expect(options.owner).toBeUndefined();
    const result = approved ? { secret: nonce(), name: 'Owner' } : undefined;
    await options.receive!(result);
    expect(receive).toHaveBeenCalledWith(rows[0], result, expect.any(Function));
    if (approved) expect(host.installed).toHaveBeenCalledWith(owner.publicKey);
    else expect(host.installed).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
});

test('cancelling a pending application retires its channel without scheduling a retry', async () => {
    using clock = deadlineClock();
    local = applicant;
    const pending = entry('applicant');
    rows = [pending];
    await coordinator.reload();
    await tick();
    const { options } = channels[0];
    cancel.mockImplementationOnce(async () => { rows = []; });
    await coordinator.cancel(pending);
    expect(options.signal.aborted).toBe(true);
    expect(options.current()).toBe(false);
    clock.advance(10_000);
    await tick();
    expect(channels).toHaveLength(1);
    expect(coordinator.entries).toEqual([]);
});

test('an interrupted exchange retries only after backoff and active work is never duplicated', async () => {
    using clock = deadlineClock();
    rows = [entry('owner', 'approved')];
    await coordinator.reload();
    await tick();
    await tick();
    expect(channels).toHaveLength(1);
    channels[0].interrupt();
    await settle();
    clock.advance(4999);
    await tick();
    expect(channels).toHaveLength(1);
    clock.advance(1);
    await tick();
    expect(channels).toHaveLength(2);
    expect(channels[1].options.request).toEqual(rows[0].request);
    expect(delivered).not.toHaveBeenCalled();
});

test('only two discovery exchanges run at once and the waiting request can take a released slot', async () => {
    using clock = deadlineClock();
    const { networkId } = entry('owner').request;
    rows = Array.from({ length: 3 }, () => {
        const pending = entry('owner', 'approved');
        pending.request.networkId = networkId;
        pending.request.applicantKey = '04' + nonce() + nonce();
        return pending;
    });
    await coordinator.reload();
    await tick();
    await tick();
    expect(channels).toHaveLength(2);
    channels[0].interrupt();
    await settle();
    await tick();
    expect(channels.map(channel => channel.options.request.secret)).toEqual(rows.map(row => row.request.secret));
    coordinator.reset();
    expect(channels.slice(1).every(channel => channel.options.signal.aborted)).toBe(true);
});

test('an admitted applicant already connected on the member channel settles a lost receipt without discovery', async () => {
    rows = [entry('owner', 'admitted')];
    host.connected.mockImplementationOnce(key => key === applicant.publicKey);
    await coordinator.reload();
    await tick();
    expect(delivered).toHaveBeenCalledWith(rows[0], expect.any(Function));
    expect(identity).not.toHaveBeenCalled();
    expect(channels).toHaveLength(0);
});

test('redelivery for an admitted but disconnected device does not announce a second installation', async () => {
    rows = [entry('owner', 'admitted')];
    await coordinator.reload();
    await tick();
    const { options, end } = channels[0];
    await options.owner!.commit();
    expect(admit).toHaveBeenCalledWith(rows[0], expect.any(Function));
    expect(host.installed).not.toHaveBeenCalled();
    end();
    await settle();
    expect(delivered).toHaveBeenCalledTimes(1);
});

test('being offline or hidden suppresses discovery and an expired queue is reloaded before use', async () => {
    using clock = deadlineClock();
    const approved = entry('owner', 'approved');
    approved.request.expiresAt = Date.now() + 2000;
    rows = [approved];
    await coordinator.reload();
    connection.onLine = false;
    await tick();
    connection.onLine = true;
    browser.hidden = true;
    await tick();
    browser.hidden = false;
    rows = [];
    clock.advance(2000);
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(coordinator.entries).toEqual([]);
    expect(channels).toHaveLength(0);
});

test('reset during identity lookup ignores the old continuation and permits a fresh attempt', async () => {
    rows = [entry('owner', 'approved')];
    const late = Promise.withResolvers<Identity>();
    identity.mockImplementationOnce(() => late.promise);
    await coordinator.reload();
    await tick();
    coordinator.reset();
    await coordinator.reload();
    await tick();
    late.resolve(owner);
    await tick();
    expect(channels).toHaveLength(1);
    expect(channels[0].options.current()).toBe(true);
});

test('a late cancellation cannot stop a new session waiting on the same request', async () => {
    local = applicant;
    const pending = entry('applicant');
    rows = [pending];
    const late = Promise.withResolvers<void>();
    cancel.mockImplementationOnce(() => late.promise);
    await coordinator.reload();
    await tick();
    const old = coordinator.cancel(pending);
    coordinator.reset();
    await coordinator.reload();
    await tick();
    late.resolve();
    await old;
    expect(channels[0].options.signal.aborted).toBe(true);
    expect(channels[1].options.current()).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
});

test('the approval action also settles when reading back the saved decision times out', async () => {
    using clock = deadlineClock();
    const pending = entry('owner');
    rows = [pending];
    await coordinator.reload();
    const late = Promise.withResolvers<JoinEntry[]>();
    read.mockImplementationOnce(() => late.promise);
    let settled = false;
    const approval = coordinator.decide(pending, true).then(() => { settled = true; });
    await settle();
    clock.advance(5000);
    await settle();
    expect(settled).toBe(true);
    expect(coordinator.failed).toBe(true);
    expect(channels).toHaveLength(0);
    late.resolve([{ ...pending, status: 'approved' }]);
    await approval;
    expect(coordinator.entries).toEqual([pending]);
});

test('a late owner decision does not reload or start discovery after reset', async () => {
    const pending = entry('owner');
    rows = [pending];
    const late = Promise.withResolvers<void>();
    decide.mockImplementationOnce(() => late.promise);
    await coordinator.reload();
    const old = coordinator.decide(pending, true);
    coordinator.reset();
    rows = [{ ...pending, status: 'approved' }];
    late.resolve();
    await old;
    expect(coordinator.ready).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(channels).toHaveLength(0);
});

test.each(['owner', 'applicant'] as const)('a late %s write cannot announce a device in a fresh session', async role => {
    local = role === 'owner' ? owner : applicant;
    rows = [entry(role, role === 'owner' ? 'approved' : 'pending')];
    await coordinator.reload();
    await tick();
    const { options } = channels[0];
    const pending = Promise.withResolvers<void>();
    if (role === 'owner') admit.mockImplementationOnce(async () => { await pending.promise; return nonce(); });
    else receive.mockImplementationOnce(() => pending.promise);
    const write = role === 'owner' ? options.owner!.commit() : options.receive!({ name: 'Desktop', secret: nonce() });
    coordinator.reset();
    pending.resolve();
    await write;
    expect(options.current()).toBe(false);
    expect(host.installed).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
});
