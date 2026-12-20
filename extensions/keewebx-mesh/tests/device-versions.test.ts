import { expect, mock, test } from 'bun:test';
import { DeviceVersions } from '../device-versions';
import type { Device } from '../store';

const peer: Device = { key: 'A', secret: 'first', name: 'Home' };
const replacement = { ...peer, secret: 'second' };
const current = () => true;

test('a real report survives reload without affecting presence, labels or a replacement pairing', () => {
    const devices = [{ ...peer }];
    const write = mock(async (edit: (devices: Device[]) => boolean) => { edit(devices); });
    const notify = mock(() => {});
    const versions = new DeviceVersions(write, notify);
    expect(versions.get(peer)).toBeUndefined();
    versions.reported(peer, '0.5.0-beta.8', current);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(versions.get(peer)).toBe('0.5.0-beta.8');
    expect(versions.get(replacement)).toBeUndefined();
    expect(devices).toEqual([{ ...peer, reportedVersion: '0.5.0-beta.8' }]);
    const reloaded = new DeviceVersions(write, notify);
    expect(reloaded.get(devices[0])).toBe('0.5.0-beta.8');
    reloaded.reported(devices[0], '0.5.0-beta.8', current);
    expect(write).toHaveBeenCalledTimes(1);
});

test('invalid versions, stale sessions and delayed writes never replace the current report', () => {
    const devices = [{ ...peer }];
    const pending: ((devices: Device[]) => boolean)[] = [];
    const versions = new DeviceVersions(async edit => { pending.push(edit); }, () => {});
    versions.reported(peer, 'untrusted', current);
    versions.reported(peer, '1.2.3', () => false);
    expect(versions.get({ ...peer, reportedVersion: 'untrusted' })).toBeUndefined();
    expect(pending).toHaveLength(0);
    versions.reported(peer, '1.2.3', current);
    versions.reported(peer, '1.2.4', current);
    expect(pending[0](devices)).toBe(false);
    expect(pending[1]([replacement])).toBe(false);
    expect(pending[1](devices)).toBe(true);
    expect(versions.get(peer)).toBe('1.2.4');
    versions.reported(peer, '1.2.5', current);
    versions.forget(peer.key);
    expect(pending[2](devices)).toBe(false);
    expect(versions.get(devices[0])).toBe('1.2.4');
});

test('storage failure does not end a session or prevent a later update', async () => {
    const devices = [{ ...peer }];
    const write = mock(async (edit: (devices: Device[]) => boolean) => { edit(devices); });
    write.mockRejectedValueOnce(Error('storage unavailable'));
    const versions = new DeviceVersions(write, () => {});
    versions.reported(peer, '1.2.3', current);
    await Promise.resolve();
    expect(versions.get(peer)).toBe('1.2.3');
    expect(devices).toEqual([peer]);
    versions.reported(peer, '1.2.4', current);
    versions.forget();
    expect(versions.get(devices[0])).toBe('1.2.4');
});
