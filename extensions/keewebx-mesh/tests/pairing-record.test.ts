import { expect, mock, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { pairingRecord } from '../pairing-record';
import type { Device } from '../store';

const old = { key: 'mini', name: 'Office', secret: 'old' };
const peer = { key: old.key, secret: 'new' };
function fixture(initial?: Device, withPrompt = true) {
    const state = { current: true, existing: initial };
    const confirm = mock(async () => true);
    const find = mock(async (_key: string) => state.existing);
    const commit = mock(async (device: Device, current: () => boolean, previous?: Device) => {
        if (!current()) throw Error('inactive');
        return previous ? { ...device, name: previous.name, alias: previous.name } : device;
    });
    const record = pairingRecord({
        current: () => state.current, find, confirm: withPrompt ? confirm : undefined, commit
    });
    return { state, record, confirm, find, commit };
}

test('the first pairing needs no vault or access to a list of devices', async () => {
    const { record, confirm, find, commit } = fixture();
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(true);
    expect(find.mock.calls).toEqual([[peer.key]]);
    expect(confirm).not.toHaveBeenCalled();
    expect(record.reason('interrupted')).toBe('interrupted');
    const { device, replaced } = await record.save(peer, 'headless', 'Mini');
    expect(device).toEqual({ ...peer, kind: 'headless', name: 'Mini', proposedName: 'Mini' });
    expect(replaced).toBe(false);
    expect(commit.mock.calls[0][2]).toBeUndefined();
    expect(record.reason('interrupted')).toBe('unconfirmed');
});

test('an issuer can pair a new browser without a vault or a replacement decision', async () => {
    const { record, find, confirm, commit } = fixture();
    const result = await record.save(peer, undefined, 'New browser');
    expect(result.replaced).toBe(false);
    expect(find).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(commit.mock.calls[0][2]).toBeUndefined();
});

test('replacement waits for explicit consent without revealing the previous alias or identifier', async () => {
    const { record, confirm, find, commit } = fixture(old);
    const asked = Promise.withResolvers<void>();
    const choice = Promise.withResolvers<boolean>();
    confirm.mockImplementation(() => {
        asked.resolve();
        return choice.promise;
    });
    const join = record.beforeJoin(peer.key, 'headless');
    await asked.promise;
    expect(confirm.mock.calls).toEqual([['replace']]);
    expect(find).toHaveBeenCalledTimes(1);
    await expect(record.save(peer, 'headless', 'Mini')).rejects.toThrow('inactive pairing');
    expect(commit).not.toHaveBeenCalled();
    choice.resolve(true);
    expect(await join).toBe(true);
    expect(find.mock.calls).toEqual([[peer.key], [peer.key]]);
    const { device, replaced } = await record.save(peer, 'headless', 'Mini');
    expect(replaced).toBe(true);
    expect(commit.mock.calls[0][2]).toBe(old);
    expect(device).toEqual({ ...peer, kind: 'headless', name: 'Mini', proposedName: 'Mini' });
    expect(record.installed).toEqual(device);
});

test('a new roster invitation for a standalone backup requires separate admission consent', async () => {
    const initial = { ...old, kind: 'headless' as const };
    const { record, confirm, commit } = fixture(initial);
    expect(await record.beforeJoin(peer.key, 'headless', true)).toBe(true);
    expect(confirm.mock.calls).toEqual([['admit-backup']]);
    await record.save({ ...peer, networkId: 'network', ownerKey: 'owner', roster: true }, 'headless');
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ roster: true }), expect.any(Function), initial, 'admit-backup');
    const cancelled = fixture(initial);
    cancelled.confirm.mockResolvedValueOnce(false);
    expect(await cancelled.record.beforeJoin(peer.key, 'headless', true)).toBe(false);
    expect(cancelled.commit).not.toHaveBeenCalled();
});

test('a replacement without a name proposal never falls back to the previous alias', async () => {
    const { record } = fixture(old);
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(true);
    const { device } = await record.save(peer, 'headless');
    expect(device).toEqual({ ...peer, kind: 'headless', name: '' });
    expect(record.installed).toEqual(device);
});

test('browser invitations and Headless invitations without a prompt cannot replace a pairing', async () => {
    for (const kind of [undefined, 'headless'] as const) {
        const { record, confirm, commit } = fixture(old, kind !== 'headless');
        expect(await record.beforeJoin(peer.key, kind)).toBe(false);
        expect(record.reason('interrupted')).toBe('duplicate');
        await expect(record.save(peer, kind)).rejects.toThrow('inactive pairing');
        expect(confirm).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
    }
});

test.each(['decline', 'cancel', 'remove', 'replace', 'identity change', 'read failure'])(
    'a pending replacement does not release join after %s', async event => {
        const { state, record, confirm, find, commit } = fixture(old);
        confirm.mockImplementation(async () => {
            if (event === 'cancel') state.current = false;
            if (event === 'remove') state.existing = undefined;
            if (event === 'replace') state.existing = { ...old, secret: 'other tab' };
            if (event === 'identity change') state.existing = { ...old, key: 'other' };
            if (event === 'read failure') find.mockRejectedValueOnce(Error('storage'));
            return event !== 'decline';
        });
        expect(await record.beforeJoin(peer.key, 'headless')).toBe(false);
        await expect(record.save(peer, 'headless')).rejects.toThrow('inactive pairing');
        expect(commit).not.toHaveBeenCalled();
        if (['replace', 'remove', 'identity change'].includes(event)) expect(record.reason()).toBe('changed');
        if (event === 'read failure') expect(record.reason()).toBe('read-failed');
    });

test('consent cannot transfer to another key, role or expired attempt', async () => {
    const { record, state, commit } = fixture(old);
    await expect(record.save(peer, 'headless')).rejects.toThrow('inactive pairing');
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(true);
    await expect(record.save({ ...peer, key: 'other' }, 'headless')).rejects.toThrow('inactive pairing');
    await expect(record.save(peer)).rejects.toThrow('inactive pairing');
    state.current = false;
    await expect(record.save(peer, 'headless')).rejects.toThrow('inactive pairing');
    expect(commit).not.toHaveBeenCalled();
});

test('a replacement losing the commit race cannot be reported as installed', async () => {
    const { record, state, commit } = fixture(old);
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(true);
    commit.mockImplementationOnce(async (_device, current, previous) => {
        state.current = false;
        expect(current()).toBe(false);
        expect(previous).toBe(old);
        throw Error('stale pairing');
    });
    await expect(record.save(peer, 'headless', 'Mini')).rejects.toThrow('stale pairing');
    expect(record.reason()).toBe('save-failed');
    expect(record.installed).toBeUndefined();
});

test('cancellation while rechecking the approved record prevents join and save', async () => {
    const { state, record, find, confirm, commit } = fixture(old);
    confirm.mockImplementation(async () => {
        find.mockImplementationOnce(async () => {
            state.current = false;
            return old;
        });
        return true;
    });
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(record.installed).toBeUndefined();
});

test('a suspended device read cannot become an empty result or a late replacement prompt', async () => {
    using clock = deadlineClock();
    const pending = Promise.withResolvers<Device>();
    const { record, find, confirm } = fixture();
    find.mockImplementation(() => pending.promise);
    const decision = record.beforeJoin(peer.key, 'headless');
    clock.advance(5000);
    expect(await decision).toBe(false);
    pending.resolve(old);
    await pending.promise;
    expect(record.reason('interrupted')).toBe('read-failed');
    expect(confirm).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(0);
});

test('a failed commit cannot be reported as a saved pairing or a transport error', async () => {
    const { record, commit } = fixture();
    commit.mockRejectedValueOnce(Error('quota'));
    await expect(record.save(peer)).rejects.toThrow('quota');
    expect(record.installed).toBeUndefined();
    expect(record.reason('interrupted')).toBe('save-failed');
});
