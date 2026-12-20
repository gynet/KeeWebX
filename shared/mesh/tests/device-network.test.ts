import { expect, test } from 'bun:test';
import { assertNetworkCurrent, beginNetworkExit, createNetworkFromLegacy, finishNetworkExit, joinDeviceNetwork, readDeviceNetwork } from '../src/device-network';

const home = 'a'.repeat(64), other = 'b'.repeat(64);
const initial = readDeviceNetwork(undefined);
const joined = joinDeviceNetwork(initial, home);
const leaving = beginNetworkExit(joined);

test('a second peer and a reconnect can reuse the current membership, never another one', () => {
    expect(joinDeviceNetwork(joined, home)).toBe(joined);
    expect(() => joinDeviceNetwork(joined, other)).toThrow('different-network');
    expect(() => finishNetworkExit(joined)).toThrow();
    expect(() => beginNetworkExit(initial)).toThrow();
});

test('a confirmed exit survives reload and blocks both joining and inviting until cleanup succeeds', () => {
    const restored = readDeviceNetwork(JSON.parse(JSON.stringify(leaving)));
    expect(beginNetworkExit(restored)).toBe(restored);
    for (const id of [home, other]) expect(() => joinDeviceNetwork(restored, id)).toThrow('exit pending');
    const cleared = finishNetworkExit(restored);
    expect(cleared.phase).toBe('detached');
    expect(joinDeviceNetwork(cleared, other).networkId).toBe(other);
});

test('an old tab cannot commit after leave and rejoin, even with the same network id', () => {
    const cleared = finishNetworkExit(leaving);
    const rejoined = joinDeviceNetwork(cleared, home);
    expect(() => assertNetworkCurrent(initial, cleared)).toThrow();
    expect(() => assertNetworkCurrent(joined, rejoined)).toThrow();
    expect(() => assertNetworkCurrent(joined, leaving)).toThrow();
    assertNetworkCurrent(rejoined, readDeviceNetwork(rejoined));
});

test('corruption and revision overflow fail closed', () => {
    for (const value of [null, {}, false, { ...joined, revision: -1 }, { ...initial, networkId: home },
        { ...leaving, networkId: '' }, { ...initial, revision: 0.5 }, { ...joined, phase: 'gone' }]) {
        expect(() => readDeviceNetwork(value)).toThrow();
    }
    expect(() => joinDeviceNetwork(initial, 'invalid')).toThrow();
    expect(() => finishNetworkExit({ ...leaving, revision: Number.MAX_SAFE_INTEGER })).toThrow();
});

test('only the pinned creator can change members, including when it is the only device left', async () => {
    const { changeMembers } = await import('../src/device-network');
    const key = '04' + 'a'.repeat(128), otherKey = '04' + 'b'.repeat(128);
    const owner = joinDeviceNetwork(initial, home, key, 'owner');
    const member = joinDeviceNetwork(initial, home, key, 'member');
    expect(changeMembers(owner, key).revision).toBe(owner.revision + 1);
    expect(() => changeMembers(owner, otherKey)).toThrow();
    expect(() => changeMembers(member, key)).toThrow();
    expect(() => changeMembers(joined, key)).toThrow();
    expect(() => changeMembers(beginNetworkExit(owner), key)).toThrow();
    expect(() => joinDeviceNetwork(member, home, key, 'owner')).toThrow();
    expect(() => joinDeviceNetwork(member, home, otherKey, 'member')).toThrow();
});

test('a legacy link can start a new Mesh without claiming an existing network', () => {
    const local = '04' + 'a'.repeat(128);
    const upgraded = createNetworkFromLegacy(joined, other, local);
    expect(upgraded).toEqual({ phase: 'joined', role: 'owner', ownerKey: local, networkId: other,
        revision: joined.revision + 1 });
    expect(() => assertNetworkCurrent(joined, upgraded)).toThrow('membership changed');
    const member = joinDeviceNetwork(initial, home, local, 'member');
    for (const network of [initial, member, leaving, upgraded, { ...joined, revision: Number.MAX_SAFE_INTEGER }]) {
        expect(() => createNetworkFromLegacy(network, 'c'.repeat(64), local)).toThrow();
    }
    expect(() => createNetworkFromLegacy(joined, home, local)).toThrow();
    expect(() => createNetworkFromLegacy(joined, other, 'invalid')).toThrow();
});
