import { expect, test } from 'bun:test';
import { generateIdentity, identity, isDigest, nonce } from '@keewebx/crypto';
import { receiveRoster as receivePeerRoster, verifyDeviceRoster } from '@keewebx/mesh';
import { publishRoster, receiveRoster, rosterMessage } from '../roster-delivery';
import type { Device } from '../store';

async function group() {
    const signer = () => generateIdentity().then(identity);
    const [owner, phone, laptop, node] = await Promise.all([signer(), signer(), signer(), signer()]);
    const pin = { ownerKey: owner.publicKey, networkId: nonce() };
    function member(key: string, name: string, kind: Device['kind']): Device {
        return { ...pin, key, kind, name: 'Private ' + name, alias: 'Private ' + name, proposedName: name,
            roster: true, admission: nonce(), secret: nonce() };
    }
    const a = member(phone.publicKey, '手机', 'mobile');
    const b = member(laptop.publicKey, 'Laptop', 'desktop');
    const c = member(node.publicKey, 'Archive', 'headless');
    const direct: Device = { ...pin, key: pin.ownerKey, name: 'My owner', roster: true, secret: a.secret };
    const publish = (version: number, list: Device[], previous?: Awaited<ReturnType<typeof publishRoster>>) =>
        publishRoster(owner, pin.networkId, version, list, previous);
    return { owner, pin, a, b, c, direct, publish };
}

test('owner shares only public labels and one independent ticket per pair of active admissions', async () => {
    const { pin, a, b, c, publish } = await group();
    const snapshot = await publish(1, [a, b, c]);
    const { roster, tickets } = snapshot;
    expect(await verifyDeviceRoster(roster, pin)).toEqual(roster);
    expect(tickets).toHaveLength(3);
    expect(new Set(tickets.map(item => item.secret)).size).toBe(3);
    const introductions = new Map<string, string>();
    for (const recipient of [a, b, c]) {
        const message = rosterMessage(snapshot, recipient);
        for (const d of [a, b, c]) {
            expect(message).not.toContain(d.secret);
            expect(message).not.toContain(d.alias!);
        }
        const packet = JSON.parse(message);
        expect(packet.roster).toEqual(roster);
        expect(packet.introductions).toHaveLength(2);
        for (const { key, secret } of packet.introductions) {
            expect(key).not.toBe(recipient.key);
            expect(isDigest(secret)).toBe(true);
            introductions.set([recipient.key, key].join('/'), secret);
        }
        const unrelated = tickets.find(t => t.first !== recipient.admission && t.second !== recipient.admission)!;
        expect(message).not.toContain(unrelated.secret);
    }
    for (const left of [a, b, c]) {
        for (const right of [a, b, c]) {
            if (left !== right) expect(introductions.get(left.key + '/' + right.key))
                .toBe(introductions.get(right.key + '/' + left.key));
        }
    }
});

test('invalid, legacy, unannounced and unrelated devices cannot enter a published snapshot', async () => {
    const { a, b, c, publish } = await group();
    const snapshot = await publish(1, [
        { ...a, proposedName: undefined }, { ...b, admission: 'bad' }, { ...c, roster: undefined },
        { ...b, networkId: nonce() }, { ...c, ownerKey: b.key }
    ]);
    expect(snapshot.roster.members).toEqual([{ key: a.key, admission: a.admission, name: '', kind: 'mobile' }]);
    expect(snapshot.tickets).toEqual([]);
    expect(() => rosterMessage(snapshot, { ...a, admission: nonce() })).toThrow('stale recipient');
    expect(() => rosterMessage(snapshot, b)).toThrow('stale recipient');
    await expect(publish(2, [{ ...b, admission: a.secret }, a])).rejects.toThrow('invalid admission');
});

test('reordering and renames preserve tickets but replacing one admission rotates only its own tickets', async () => {
    const { a, b, c, publish } = await group();
    const original = await publish(1, [a, b, c]);
    const rename = await publish(2, [c, { ...b, proposedName: 'Updated' }, a], original);
    expect(rename.tickets).toEqual(original.tickets);
    const replaced = { ...b, admission: nonce(), secret: nonce() };
    const next = await publish(3, [a, replaced, c], rename);
    const retained = original.tickets.filter(ticket => next.tickets.some(t => t.secret === ticket.secret));
    expect(retained).toHaveLength(1);
    expect(new Set([retained[0].first, retained[0].second])).toEqual(new Set([a.admission, c.admission]));
    const damaged = structuredClone(original);
    damaged.tickets[0].secret = a.secret;
    await expect(publish(2, [a, b, c], damaged)).rejects.toThrow('invalid introduction');
    damaged.tickets.shift();
    await expect(publish(2, [a, b, c], damaged)).rejects.toThrow('missing introduction');
});

test('the shared receiver also works with a bare Headless pairing and no UI or previous snapshot', async () => {
    const { pin, a, b, c, direct, publish } = await group();
    const nodeOwner = { ...pin, key: direct.key, secret: direct.secret, roster: true as const };
    const initial = await publish(1, [a, b]);
    const joined = await receivePeerRoster(pin, a.key, nodeOwner, [nodeOwner], undefined, rosterMessage(initial, a));
    const peer = joined!.devices[1];
    expect(peer).toMatchObject({ ...pin, key: b.key, admission: b.admission, proposedName: b.proposedName });
    expect(peer).not.toHaveProperty('alias');
    const next = await publish(2, [a, b, c], initial);
    const gossip = JSON.stringify({ roster: next.roster });
    const reloaded = await receivePeerRoster(pin, a.key, peer, joined!.devices, undefined, gossip);
    expect(reloaded!.devices).toEqual(joined!.devices);
    expect(await receivePeerRoster(pin, a.key, { ...peer, admission: nonce() }, joined!.devices, undefined, gossip))
        .toBeUndefined();
    expect(await receivePeerRoster(pin, a.key, { ...peer, secret: nonce() }, joined!.devices, undefined, gossip))
        .toBeUndefined();
    const full = await receivePeerRoster(pin, a.key, nodeOwner, reloaded!.devices, reloaded!.roster, rosterMessage(next, a));
    expect(full!.devices).toHaveLength(3);
});

test('public gossip can remove a peer but only a same-snapshot owner message can add missing peers', async () => {
    const { pin, a, b, c, direct, publish } = await group();
    const initial = await publish(1, [a, b]);
    const joined = await receiveRoster(pin, a.key, direct, [direct], undefined, rosterMessage(initial, a));
    expect(joined!.removed).toBe(false);
    const [owner, laptop] = joined!.devices;
    expect(owner).toEqual(direct);
    expect(laptop).toMatchObject({ ...pin, key: b.key, roster: true, name: 'Laptop', admission: b.admission });
    const alias = { ...laptop, alias: 'Local', name: 'Local', lastSeen: 42, lastConnection: { path: 'direct' as const, at: 42 } };
    const list = [direct, alias];
    const next = await publish(2, [a, { ...b, proposedName: 'Renamed' }, c], initial);
    const gossip = JSON.stringify({ roster: next.roster });
    const updated = await receiveRoster(pin, a.key, alias, list, joined!.roster, gossip);
    expect(updated!.devices).toEqual([direct, { ...alias, proposedName: 'Renamed' }]);
    expect(alias.proposedName).toBe('Laptop');
    const ownerMessage = rosterMessage(next, a);
    await expect(receiveRoster(pin, a.key, alias, list, joined!.roster, ownerMessage))
        .rejects.toThrow('owner introductions only');
    const completed = await receiveRoster(pin, a.key, direct, updated!.devices, updated!.roster, ownerMessage);
    expect(completed!.devices.map(d => d.key).sort()).toEqual([pin.ownerKey, b.key, c.key].sort());
    expect(completed!.devices.find(d => d.key === c.key)).toMatchObject({ ...pin, kind: 'headless', admission: c.admission });
    expect(await receiveRoster(pin, a.key, direct, completed!.devices, completed!.roster, ownerMessage)).toBeUndefined();
    expect(await receiveRoster(pin, a.key, alias, completed!.devices, completed!.roster, gossip)).toBeUndefined();

    const removal = await publish(3, [a, { ...b, proposedName: 'Renamed' }], next);
    const reduced = await receiveRoster(pin, a.key, alias, completed!.devices, next.roster,
        JSON.stringify({ roster: removal.roster }));
    expect(reduced!.devices).toEqual(updated!.devices);
    expect(await receiveRoster(pin, a.key, direct, reduced!.devices, reduced!.roster, ownerMessage)).toBeUndefined();
});

test('a newer admission never inherits an alias, previous heartbeat or ticket, even if gossip arrives first', async () => {
    const { pin, a, b, c, direct, publish } = await group();
    const first = await publish(1, [a, b, c]);
    const joined = await receiveRoster(pin, a.key, direct, [direct], undefined, rosterMessage(first, a));
    const list = joined!.devices;
    const old = list.find(d => d.key === c.key)!;
    Object.assign(old, { name: 'Local alias', alias: 'Local alias', lastSeen: 123, lastConnection: { path: 'relay', at: 123 } });
    const sender = list.find(d => d.key === b.key)!;
    const fresh = { ...c, admission: nonce(), secret: nonce() };
    const next = await publish(2, [a, b, fresh], first);
    const publicUpdate = JSON.stringify({ roster: next.roster });
    expect(await receiveRoster(pin, a.key, old, list, first.roster, publicUpdate)).toBeUndefined();
    const learned = await receiveRoster(pin, a.key, sender, list, first.roster, publicUpdate);
    expect(learned!.devices.some(d => d.key === c.key)).toBe(false);
    const authorized = await receiveRoster(pin, a.key, direct, learned!.devices, next.roster, rosterMessage(next, a));
    const replacement = authorized!.devices.find(d => d.key === c.key)!;
    expect(replacement.secret).not.toBe(old.secret);
    expect(replacement.alias).toBeUndefined();
    expect(replacement.lastSeen).toBeUndefined();
    expect(replacement.lastConnection).toBeUndefined();
    expect(replacement.admission).toBe(fresh.admission);
    expect(replacement.name).toBe('Archive');
    const later = await publish(3, [a, b, fresh], next);
    expect(await receiveRoster(pin, a.key, old, authorized!.devices, next.roster,
        JSON.stringify({ roster: later.roster }))).toBeUndefined();
});

test('removing the local key or rotating its own admission retires the entire directory', async () => {
    const { pin, a, b, direct, publish } = await group();
    const first = await publish(1, [a, b]);
    const joined = await receiveRoster(pin, a.key, direct, [direct], undefined, rosterMessage(first, a));
    for (const list of [[b], [{ ...a, admission: nonce() }, b]]) {
        const next = await publish(2, list, first);
        const result = await receiveRoster(pin, a.key, joined!.devices[1], joined!.devices, first.roster,
            JSON.stringify({ roster: next.roster }));
        expect(result).toEqual({ removed: true, devices: [], roster: next.roster });
    }
});

test('a changed signature, a same-version fork or a modified envelope cannot introduce a member', async () => {
    const { pin, a, b, c, direct, publish } = await group();
    const initial = await publish(1, [a]);
    const fork = await publish(1, [a, b]);
    expect(await receiveRoster(pin, a.key, direct, [direct], initial.roster, rosterMessage(fork, a))).toBeUndefined();
    const next = await publish(2, [a, b, c]);
    const receive = (packet: unknown) => receiveRoster(pin, a.key, direct, [direct], initial.roster, JSON.stringify(packet));
    await expect(receive({ roster: { ...next.roster, version: 3 } })).rejects.toThrow('signature');
    const { roster, introductions } = JSON.parse(rosterMessage(next, a));
    await expect(receive({ roster, ignored: 42 })).rejects.toThrow('envelope');
    for (const invalid of [null, [null], [introductions[0], introductions[0]],
        [{ key: a.key, secret: nonce() }], [{ key: b.key, secret: direct.secret }],
        [{ key: b.key, secret: 'bad' }], [{ ...introductions[0], extra: true }]]) {
        await expect(receive({ roster, introductions: invalid })).rejects.toThrow('introduction');
    }
});
