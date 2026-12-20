import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { issueDeviceRoster, newerRoster, verifyDeviceRoster, type RosterDevice } from '../src';
import { signer } from './network-fixture';

async function group() {
    const [owner, phone, laptop] = await Promise.all([signer(), signer(), signer()]);
    const pin = { networkId: nonce(), ownerKey: owner.publicKey };
    const mobile: RosterDevice = { key: phone.publicKey, admission: nonce(), name: '手机 🔋', kind: 'mobile' };
    const desktop: RosterDevice = { key: laptop.publicKey, admission: nonce(), name: '', kind: 'desktop' };
    const issue = (version: number, members: RosterDevice[]) => issueDeviceRoster(owner, pin.networkId, version, members);
    return { owner, pin, phone, mobile, desktop, issue };
}

test('a full snapshot can travel through another member and clear the last device', async () => {
    const { issue, mobile, desktop, pin } = await group();
    const initial = await issue(1, []);
    const list = await issue(4, [mobile, desktop]);
    const received = await verifyDeviceRoster(JSON.parse(JSON.stringify(list)), pin);
    expect(received).toEqual(list);
    expect(received.members.map(member => member.key)).toEqual([mobile.key, desktop.key].sort());
    const empty = await verifyDeviceRoster(await issue(9, []), pin);
    expect(empty.members).toEqual([]);
    expect(newerRoster(undefined, initial)).toBe(true);
    expect(newerRoster(initial, received)).toBe(true);
    expect(newerRoster(received, empty)).toBe(true);
    expect(newerRoster(empty, received)).toBe(false);
    expect(newerRoster(received, list)).toBe(false);
    expect(newerRoster(received, await issue(4, [mobile]))).toBe(false);
});

test('another network or a member with its own valid signature cannot replace the owner', async () => {
    const { owner, pin, phone, issue } = await group();
    const current = await issue(1, []);
    const other = await issueDeviceRoster(owner, nonce(), 7, []);
    const member = await issueDeviceRoster(phone, pin.networkId, 8, []);
    for (const incoming of [other, member]) {
        expect(newerRoster(current, incoming)).toBe(false);
        await expect(verifyDeviceRoster(incoming, pin)).rejects.toThrow('identity');
        await expect(verifyDeviceRoster({ ...incoming, ...pin }, pin)).rejects.toThrow('signature');
    }
    await expect(issueDeviceRoster({ publicKey: owner.publicKey, sign: phone.sign }, pin.networkId, 2, []))
        .rejects.toThrow('signature');
});

test('the owner signs every field, including admission, name, kind and the complete member set', async () => {
    const { issue, mobile, desktop, pin } = await group();
    const list = await issue(1, [mobile]);
    for (const change of [{ name: 'Elsewhere' }, { key: desktop.key }, { admission: nonce() }, { kind: 'headless' }]) {
        await expect(verifyDeviceRoster({ ...list, members: [{ ...mobile, ...change }] }, pin)).rejects.toThrow('signature');
    }
    for (const change of [{ members: [] }, { version: 2 }, { signature: nonce() + nonce() }]) {
        await expect(verifyDeviceRoster({ ...list, ...change }, pin)).rejects.toThrow('signature');
    }
});

test('pair secrets, hidden fields and accessors are rejected before signing or forwarding', async () => {
    const { issue, mobile, pin } = await group();
    const list = await issue(1, [mobile]);
    const extra = { ...mobile, secret: nonce() };
    const hidden = Object.defineProperty({ ...mobile }, 'secret', { value: nonce() });
    let read = false;
    const accessor = { ...mobile, get name() { read = true; return mobile.name; } };
    for (const members of [[extra], [hidden], [accessor], Object.assign([mobile], { secret: nonce() }),
        new Array<RosterDevice>(1)]) {
        await expect(issue(1, members)).rejects.toThrow();
        await expect(verifyDeviceRoster({ ...list, members }, pin)).rejects.toThrow();
    }
    expect(read).toBe(false);
    for (const value of [null, false, [], {}, { ...list, secret: nonce() }, { ...list, members: {} },
        { ...list, signature: '' }, { ...list, signature: 'A'.repeat(128) }]) {
        await expect(verifyDeviceRoster(value, pin)).rejects.toThrow();
    }
});

test('only canonical device metadata and positive exact versions are accepted', async () => {
    const { issue, owner, mobile, pin } = await group();
    for (const bad of ['', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), nonce() + '0']) {
        await expect(issueDeviceRoster(owner, bad, 1, [])).rejects.toThrow('header');
        await expect(issue(1, [{ ...mobile, admission: bad }])).rejects.toThrow('admission');
    }
    for (const version of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(issue(version, [])).rejects.toThrow('header');
    }
    const list = await issue(Number.MAX_SAFE_INTEGER, [{ ...mobile, name: 'x'.repeat(50), kind: 'headless' }]);
    expect(await verifyDeviceRoster(list, pin)).toEqual(list);
    for (const name of [' Lead', 'Tail ', 'a\nb', '\u0000', '\ud800', '\u2028', '\u2029', '\u202e', 'x'.repeat(51)]) {
        await expect(issue(1, [{ ...mobile, name }])).rejects.toThrow('name');
    }
    for (const key of [nonce(), '02' + 'a'.repeat(128), '04' + 'A'.repeat(128)]) {
        await expect(issue(1, [{ ...mobile, key }])).rejects.toThrow('admission');
    }
    for (const change of [{ kind: null }, { kind: 'tablet' }, { kind: undefined }, { name: null }]) {
        await expect(verifyDeviceRoster({ ...list, members: [{ ...mobile, ...change }] }, pin)).rejects.toThrow('device');
    }
});

test('the owner, repeated keys, reused admissions and reordered snapshots are rejected', async () => {
    const { issue, pin, mobile, desktop } = await group();
    await expect(issue(1, [{ ...mobile, key: pin.ownerKey }])).rejects.toThrow('members');
    await expect(issue(1, [mobile, { ...desktop, key: mobile.key }])).rejects.toThrow('members');
    await expect(issue(1, [mobile, { ...desktop, admission: mobile.admission }])).rejects.toThrow('duplicate');
    const list = await issue(1, [mobile, desktop]);
    await expect(verifyDeviceRoster({ ...list, members: [...list.members].reverse() }, pin)).rejects.toThrow('members');
});

test('64 members fit and the 65th is rejected on both paths', async () => {
    const { issue, pin } = await group();
    const devices = await Promise.all(Array.from({ length: 65 }, signer));
    const members = devices.map(device => ({ key: device.publicKey, admission: nonce(), name: '' }));
    const list = await issue(1, members.slice(0, 64));
    expect((await verifyDeviceRoster(list, pin)).members).toHaveLength(64);
    await expect(issue(1, members)).rejects.toThrow('size');
    await expect(verifyDeviceRoster({ ...list, members }, pin)).rejects.toThrow('size');
});

test('asynchronous signing and verification each detach their inputs before yielding', async () => {
    const { issue, pin, mobile, desktop } = await group();
    const members = [mobile];
    const signing = issue(1, members);
    members.push(desktop);
    mobile.name = 'Changed after signing began';
    const list = await signing;
    expect(list.members).toHaveLength(1);
    expect(list.members[0].name).toBe('手机 🔋');
    const message = structuredClone(list);
    const verifying = verifyDeviceRoster(message, pin);
    message.members[0].admission = nonce();
    message.members.push(desktop);
    const result = await verifying;
    expect(result).toEqual(list);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.members)).toBe(true);
    expect(Object.isFrozen(result.members[0])).toBe(true);
});
