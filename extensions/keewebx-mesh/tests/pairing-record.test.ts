import { expect, mock, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { pairingRecord } from '../pairing-record';
import type { Device } from '../store';

const old = { key: 'mini', name: 'Office', secret: 'old' };
const peer = { key: old.key, secret: 'new' };
function fixture(initial?: Device) {
    const state = { current: true, managed: true, existing: initial };
    const confirm = mock(async () => true);
    const find = mock(async () => state.existing);
    const commit = mock(async (device: Device, current: () => boolean, previous?: Device) => {
        if (!current()) throw Error('inactive');
        return previous ? { ...device, name: previous.name } : device;
    });
    const record = pairingRecord('', {
        current: () => state.current, canManage: () => state.managed, find, confirm, commit
    });
    return { state, record, confirm, find, commit };
}

test('the first pairing can be saved without browsing any previous devices', async () => {
    const { state, record, confirm, commit } = fixture();
    state.managed = false;
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(record.reason('interrupted')).toBe('interrupted');
    const { device, replaced } = await record.save(peer, 'headless', 'Mini');
    expect(device).toEqual({ ...peer, kind: 'headless', name: 'Mini', proposedName: 'Mini' });
    expect(replaced).toBe(false);
    expect(commit.mock.calls[0][2]).toBeUndefined();
    expect(record.reason('interrupted')).toBe('unconfirmed');
});

test('only the approved replacement reaches storage and the committed alias wins', async () => {
    const { record, confirm, commit } = fixture(old);
    expect(await record.beforeJoin(peer.key, 'headless')).toBe(true);
    expect(confirm).toHaveBeenCalledWith({ key: old.key, name: old.name });
    expect(commit).not.toHaveBeenCalled();
    const { replaced } = await record.save(peer, 'headless', 'Mini');
    expect(replaced).toBe(true);
    expect(commit.mock.calls[0][2]).toBe(old);
    expect(record.installed?.name).toBe(old.name);
});

test('a locked profile never discloses the old name, and a browser cannot silently replace a pairing', async () => {
    for (const locked of [true, false]) {
        const { state, record, confirm, commit } = fixture(old);
        state.managed = !locked;
        expect(await record.beforeJoin(peer.key, locked ? 'headless' : undefined)).toBe(false);
        expect(record.reason('interrupted')).toBe(locked ? 'locked' : 'duplicate');
        expect(confirm).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
    }
});

test.each(['decline', 'lock', 'cancel', 'remove', 'replace', 'read failure'])(
    'a pending replacement does not release join after %s', async event => {
        const { state, record, confirm, find, commit } = fixture(old);
        confirm.mockImplementation(async () => {
            if (event === 'lock') state.managed = false;
            if (event === 'cancel') state.current = false;
            if (event === 'remove') state.existing = undefined;
            if (event === 'replace') state.existing = { ...old, secret: 'other tab' };
            if (event === 'read failure') find.mockRejectedValueOnce(Error('storage'));
            return event !== 'decline';
        });
        expect(await record.beforeJoin(peer.key, 'headless')).toBe(false);
        expect(commit).not.toHaveBeenCalled();
        if (event === 'replace' || event === 'remove') expect(record.reason()).toBe('changed');
        if (event === 'read failure') expect(record.reason()).toBe('read-failed');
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
