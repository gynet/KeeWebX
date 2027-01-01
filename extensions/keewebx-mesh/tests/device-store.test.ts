import { afterAll, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { IoBrowserCache } from 'storage/io-browser-cache';
import { Logger } from 'util/logger';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { acceptTransfer, authorizeTransfer, joinDeviceNetwork, makeTransferOffer, readDeviceNetwork } from '@keewebx/mesh';
import { ConnectMembers } from '@keewebx/mesh/connect';
import type { Device, Removal, VaultState } from '../store';
import { deviceNames, memberAlias, type MemberLabel } from '../member-state';
import { publishRoster, receiveRoster, rosterMessage } from '../roster-delivery';
import { OwnershipExchange } from '../ownership';
import { watchReport } from '../revisions/report-changes';
import { requestReader } from '../revisions/transaction';
import { deviceKey, vaultStateKey } from '../records';
import { maxRequestsPerMember } from '../join-request';

const peer = { key: 'one', secret: 'original', name: 'Phone' };
const current = () => true;
const io = new IoBrowserCache({ cacheName: 'files', logger: new Logger('test', undefined, Logger.Level.Off) });
mock.module('storage', () => ({ Storage: { cache: { io } } }));
const { autofillNamespace, addDevice, devices, findDevice, saveDeviceLabel, saveProposedName, withdraw, beginLeave, finishLeave,
    clearRemoval, deviceDirectory, grantSecret, hasGrant, inbox, isCurrentRemoval, removeDevice, receivedCopyStopped, state, stopGrants, storeRoster,
    storedRoster, withdrawals, commitOwnership, acknowledgeOwnership, updatePendingOffer, recordDeviceActivity,
    canCreateMeshWithBackup, createMeshWithBackup, hasLegacyLinks, hasMeshMembership } = await import('../store');
const { commitAccess, localKey, localState, testOrigin } = await import('../autofill-records');
const { enablePeer, prepareImport, seedBase, trackImportedPeer } = await import('../enrollment');
const { rosterSync } = await import('../roster-sync');
const { acknowledgeJoinRequest, admitApplicant, cancelJoin, decideJoin, deliveredJoin, readJoinEntries,
    receiveDecision, receiveJoinRequest, saveJoinRequest, watchJoinRequests } = await import('../join-store');

// Only prefix ranges are used for scanning grant records and clearing queues.
const originalRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: {
    bound(lower: string[], upper: unknown[], lowerOpen: boolean, upperOpen: boolean) {
        expect([upper, lowerOpen, upperOpen]).toEqual([[...lower, []], false, true]);
        return { lower };
    }
} });
afterAll(() => {
    if (originalRange) Object.defineProperty(globalThis, 'IDBKeyRange', originalRange);
    else Reflect.deleteProperty(globalThis, 'IDBKeyRange');
});

// Model the cloned read and the separate commit step of the device-list
// transaction, including the possibility that a successful put rolls back.
function profile(...initial: Device[]) {
    const devicesId = JSON.stringify(['device-sync-devices', 1]);
    let data = new Map<string, unknown>([[devicesId, structuredClone(initial)]]);
    let writes = 0;
    let rollback = false;
    const db = {
        vaults: new Map<string, VaultState>(),
        deleted: [] as string[][],
        join(role: 'owner' | 'member', ownerKey: string, networkId = nonce()) {
            const network = joinDeviceNetwork(readDeviceNetwork(undefined), networkId, ownerKey, role);
            data.set(JSON.stringify(['device-sync-membership', 1]), network);
            return network;
        },
        notices: () => [...data].filter(([key]) => JSON.parse(key)[0] === 'device-sync-removal')
            .map(([, row]) => structuredClone(row) as Removal),
        writes: () => writes,
        failCommit: () => { rollback = true; }
    };
    io.db = {
        name: 'test-' + nonce(),
        transaction(_name: string, mode: string) {
            const staged = structuredClone(data);
            let aborted = false;
            const vaults = structuredClone(db.vaults);
            const deleted: string[][] = [];
            const steps: (() => void)[] = [];
            const events = new EventTarget();
            const tx = {
                oncomplete() {}, onabort() {},
                db: io.db,
                addEventListener: events.addEventListener.bind(events),
                abort() { aborted = true; this.onabort(); },
                objectStore: () => ({
                    transaction: tx,
                    get(key: IDBValidKey) {
                        const request = { result: structuredClone(staged.get(JSON.stringify(key))), onsuccess() {} };
                        steps.push(() => request.onsuccess());
                        return request;
                    },
                    put(next: unknown, key: IDBValidKey) {
                        const encoded = JSON.stringify(key);
                        if (encoded === devicesId) writes++;
                        staged.set(encoded, structuredClone(next));
                    },
                    delete(range: IDBKeyRange | IDBValidKey[]) {
                        if (Array.isArray(range)) return staged.delete(JSON.stringify(range));
                        const prefix = range.lower as string[];
                        deleted.push(prefix);
                        for (const key of staged.keys()) {
                            const path = JSON.parse(key);
                            if (prefix.every((part, index) => part === path[index])) staged.delete(key);
                        }
                    },
                    openCursor(range: IDBKeyRange) {
                        expect(range.lower).toEqual(['device-sync']);
                        const keys = vaults.keys();
                        const cursor = {
                            onsuccess() {},
                            get result() {
                                const id = keys.next().value;
                                if (!id) return null;
                                return {
                                    key: ['device-sync', id],
                                    value: structuredClone(vaults.get(id)),
                                    update: (value: VaultState) => vaults.set(id, structuredClone(value)),
                                    delete: () => vaults.delete(id),
                                    continue: () => steps.push(() => cursor.onsuccess())
                                };
                            }
                        };
                        steps.push(() => cursor.onsuccess());
                        return cursor;
                    }
                })
            };
            queueMicrotask(() => {
                while (steps.length && !aborted) steps.shift()!();
                if (aborted) return;
                if (rollback && mode === 'readwrite') { rollback = false; tx.abort(); return; }
                data = staged;
                db.vaults = vaults;
                db.deleted.push(...deleted);
                events.dispatchEvent(new Event('complete'));
                tx.oncomplete();
            });
            return tx;
        }
    } as unknown as IDBDatabase;
    return db;
}

test('a damaged device record fails the read without returning an empty list or replacing the record', async () => {
    const db = profile(null as unknown as Device);
    await expect(devices()).rejects.toThrow('invalid device list');
    await expect(findDevice(peer.key)).rejects.toThrow('invalid device list');
    expect(db.writes()).toBe(0);
});

const replacement = { ...peer, secret: 'new', ...deviceNames('', 'New phone') };
const tablet = { key: 'two', secret: 'tablet', name: 'Tablet' };

test('ambiguous records for one key never authorize a replacement', async () => {
    const db = profile(peer, { ...peer, secret: 'different' });
    await expect(findDevice(peer.key)).rejects.toThrow('invalid device list');
    await expect(addDevice(replacement, current, peer)).rejects.toThrow('invalid device list');
    expect(db.writes()).toBe(0);
});

test('a new pairing cannot silently replace a device or reuse consent for a different one', async () => {
    const db = profile(tablet);
    expect(await findDevice(peer.key)).toBeUndefined();
    expect(await addDevice(peer, current)).toEqual(peer);
    expect(await findDevice(peer.key)).toEqual(peer);
    await expect(addDevice(replacement, current)).rejects.toThrow('invalid pairing');
    await expect(addDevice(replacement, current, { ...peer, key: tablet.key })).rejects.toThrow('stale pairing');
    await expect(addDevice(peer, current, peer)).rejects.toThrow('stale pairing');
    await expect(addDevice(replacement, () => false, peer)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(1);
    expect(await devices()).toEqual([tablet, peer]);
});

test('re-pairing keeps the latest alias and revokes only this device across every vault', async () => {
    const db = profile(peer, tablet);
    const previous = await findDevice(peer.key);
    await saveDeviceLabel(peer, { name: 'Personal' }, current);
    const copy = { key: tablet.key, id: 'other' };
    const storage = { key: tablet.key, scope: 'v', grantId: 'other' };
    const bytes = new Uint8Array([1, 2]).buffer;
    db.vaults.set('shared', {
        peers: [peer, tablet],
        copyGrants: [{ key: peer.key, id: 'one', sync: true }, copy],
        storageGrants: [{ key: peer.key, scope: 'v', grantId: 'old' }, storage],
        previous: bytes
    });
    db.vaults.set('legacy', { peers: [{ ...peer, scope: 'old', grantId: 'sync' }] });
    db.vaults.set('unrelated', { peers: [tablet] });
    const saved = await addDevice(replacement, current, previous);
    expect(saved).toEqual({ ...replacement, name: 'Personal', alias: 'Personal' });
    expect(await devices()).toEqual([saved, tablet]);
    expect(db.vaults).toEqual(new Map([
        ['shared', { peers: [tablet], copyGrants: [copy], storageGrants: [storage], previous: bytes }],
        ['unrelated', { peers: [tablet] }]
    ]));
    expect(db.deleted).toEqual([
        ['device-sync-removal', peer.key],
        ['file-data', 'shared', 'revisions', 'v', 'queue', peer.key],
        ['file-data', 'shared', 'revisions', 'v', 'stored', peer.key],
        ['file-data', 'legacy', 'revisions', 'old', 'queue', peer.key]
    ]);
});

test('a replacement cannot undo a newer pairing or resurrect a device removed in another tab', async () => {
    const db = profile(peer);
    const active = await addDevice(replacement, current, peer);
    expect(memberAlias(active)).toBe('Phone');
    const later = { ...replacement, secret: 'late' };
    await expect(addDevice(later, current, peer)).rejects.toThrow('stale pairing');
    await expect(withdraw(peer, '', current)).rejects.toThrow('stale pairing');
    expect(await devices()).toEqual([active]);
    await withdraw(active, '', current);
    await expect(addDevice(later, current, active)).rejects.toThrow('stale pairing');
    expect(await devices()).toEqual([]);
    expect(db.writes()).toBe(2);
});

test('a lock during grant cleanup or a commit failure rolls back both the pairing and its grants', async () => {
    const db = profile(peer);
    const original = { peers: [peer], storageGrants: [{ key: peer.key, scope: 'v', grantId: 'old' }] };
    db.vaults.set('first', original);
    db.vaults.set('second', original);
    let checks = 0;
    await expect(addDevice(replacement, () => ++checks < 3, peer)).rejects.toThrow('stale pairing');
    db.failCommit();
    await expect(addDevice(replacement, current, peer)).rejects.toThrow();
    expect(await devices()).toEqual([peer]);
    expect(db.vaults).toEqual(new Map([['first', original], ['second', original]]));
    expect(db.deleted).toEqual([]);
});

test('withdrawing a storage scope still preserves the pairing and unrelated vault grants', async () => {
    const db = profile(peer);
    const old = { key: peer.key, scope: 'v', grantId: 'revoked' };
    const keep = { key: peer.key, scope: 'other', grantId: 'kept' };
    db.vaults.set('first', { peers: [], storageGrants: [old, keep] });
    db.vaults.set('second', { peers: [], storageGrants: [keep] });
    expect(await withdraw(peer, old.scope, current)).toBe('first');
    expect(await devices()).toEqual([peer]);
    expect(db.vaults.get('first')?.storageGrants).toEqual([keep]);
    expect(db.vaults.get('second')?.storageGrants).toEqual([keep]);
    expect(db.deleted).toEqual([
        ['file-data', 'first', 'revisions', old.scope, 'queue', peer.key],
        ['file-data', 'first', 'revisions', old.scope, 'stored', peer.key]
    ]);
});

test('a vault withdrawal refreshes observers exactly once after commit, never on rollback', async () => {
    const db = profile(peer);
    const scope = nonce();
    db.vaults.set('received', { peers: [{ ...peer, scope, secret: await grantSecret(scope, peer.secret) }] });
    const changed = mock(() => {});
    const browser = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.assign(globalThis, { window: new EventTarget(), document: new EventTarget() });
    const stop = watchReport(io.db!, 'received', changed);
    try {
        db.failCommit();
        await expect(withdraw(peer, scope, current)).rejects.toThrow();
        expect(changed).not.toHaveBeenCalled();
        expect(await withdraw(peer, scope, current)).toBe('received');
        expect(await withdraw(peer, scope, current)).toBeUndefined();
        expect(changed).toHaveBeenCalledTimes(1);
    } finally {
        stop();
        if (browser) Object.defineProperty(globalThis, 'window', browser);
        else Reflect.deleteProperty(globalThis, 'window');
        if (document) Object.defineProperty(globalThis, 'document', document);
        else Reflect.deleteProperty(globalThis, 'document');
    }
});

test('legacy aliases survive remote renames and clearing reveals the most recent proposal', async () => {
    const other = { ...peer, key: 'two', name: 'Tablet' };
    const db = profile(peer, other);
    expect(await saveProposedName(peer, 'Phone', current)).toBe(true);
    expect(await saveProposedName(peer, '  Work phone  ', current)).toBe(true);
    expect(await saveProposedName(peer, 'Work phone', current)).toBe(false);
    expect(await devices()).toEqual([{ ...peer, alias: 'Phone', proposedName: 'Work phone' }, other]);
    await saveDeviceLabel(peer, { name: '' }, current);
    await saveDeviceLabel(peer, { name: '' }, current);
    expect(await devices()).toEqual([{ ...peer, name: 'Work phone', proposedName: 'Work phone' }, other]);
    expect(db.writes()).toBe(3);
});

test('alias changes use the committed record and can pin the same text as the peer proposal', async () => {
    const paired = { ...peer, ...deviceNames('', 'Phone') };
    const db = profile(paired);
    await saveDeviceLabel(paired, { name: 'Phone' }, current);
    await saveDeviceLabel(paired, { name: '  Phone  ' }, current);
    expect(await saveProposedName(paired, 'Studio', current)).toBe(true);
    const [saved] = await devices();
    expect(saved.name).toBe('Phone');
    expect(memberAlias(saved)).toBe('Phone');
    await saveDeviceLabel(paired, { name: '' }, current);
    expect(await saveProposedName(paired, 'Tablet', current)).toBe(true);
    await saveDeviceLabel(paired, { kind: 'mobile' }, current);
    await saveDeviceLabel(paired, { kind: 'mobile' }, current);
    expect(await devices()).toEqual([{ ...peer, name: 'Tablet', proposedName: 'Tablet', kind: 'mobile' }]);
    expect(db.writes()).toBe(5);
});

test('the committed role is immutable for both legacy and network Headless pairings', async () => {
    for (const networkId of [undefined, nonce()]) {
        const node: Device = { ...peer, kind: 'headless', networkId };
        const browser: Device = { ...tablet, kind: 'mobile', networkId };
        const db = profile(node, browser);
        const outdated: Device = { ...node, kind: 'desktop' };
        await expect(saveDeviceLabel(outdated, { kind: 'mobile' }, current)).rejects.toThrow('fixed peer role');
        await expect(saveDeviceLabel(node, { kind: undefined }, current)).rejects.toThrow('fixed peer role');
        const forged = { kind: 'headless' } as unknown as MemberLabel;
        await expect(saveDeviceLabel(browser, forged, current)).rejects.toThrow('fixed peer role');
        expect(db.writes()).toBe(0);
        expect(await devices()).toEqual([node, browser]);

        await saveDeviceLabel(node, { name: 'Mini' }, current);
        await saveDeviceLabel(browser, { kind: 'desktop' }, current);
        expect(await devices()).toEqual([{ ...node, name: 'Mini', alias: 'Mini' }, { ...browser, kind: 'desktop' }]);
        await saveDeviceLabel(browser, { kind: undefined }, current);
        expect((await findDevice(browser.key))?.kind).toBeUndefined();
    }
});

test('late proposals, stale callers and invalid names cannot change a pairing', async () => {
    const db = profile(peer);
    expect(await saveProposedName({ ...peer, secret: 'changed' }, 'New name', current)).toBe(false);
    expect(await saveProposedName({ ...peer, key: 'missing' }, 'New name', current)).toBe(false);
    expect(await saveProposedName(peer, 'New name', () => false)).toBe(false);
    await expect(saveProposedName(peer, 'Bad\u202ename', current)).rejects.toThrow();
    await expect(saveDeviceLabel(peer, { name: 'New name' }, () => false)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(0);
    expect(await devices()).toEqual([peer]);
});

test('a rolled-back proposal never reports a committed change', async () => {
    const db = profile(peer);
    db.failCommit();
    await expect(saveProposedName(peer, 'New name', current)).rejects.toThrow();
    expect(await devices()).toEqual([peer]);
});

const owner = { key: '04' + 'a'.repeat(128), secret: nonce(), name: 'Owner' };
const member = { key: '04' + 'b'.repeat(128), secret: nonce(), name: 'Member' };
const otherMember = { key: '04' + 'c'.repeat(128), secret: nonce(), name: 'Other' };

function snapshot(networkId: string, version: number) {
    return {
        roster: { networkId, version, ownerKey: owner.key, signature: nonce(), members: [] },
        tickets: []
    };
}

test('only the stored owner role permits removing a member, even for a peer without network metadata', async () => {
    const db = profile(owner, otherMember);
    const network = db.join('member', owner.key);
    await expect(removeDevice(otherMember, current)).rejects.toThrow('owner required');
    await expect(removeDevice(owner, current)).rejects.toThrow('owner required');
    await expect(withdraw({ ...otherMember, ownerKey: otherMember.key }, '', current)).rejects.toThrow('owner required');
    expect(await deviceDirectory()).toEqual({ network, devices: [owner, otherMember] });
    expect(db.notices()).toEqual([]);
});

test('dependency readiness reads only committed modern membership and never adopts legacy devices', async () => {
    const fresh = profile();
    expect(await hasMeshMembership()).toBe(false);
    expect(fresh.writes()).toBe(0);
    const old = profile(peer);
    expect(await hasMeshMembership()).toBe(false);
    expect(old.writes()).toBe(0);
    await deviceDirectory();
    const writes = old.writes();
    expect(await hasMeshMembership()).toBe(false);
    expect(old.writes()).toBe(writes);
    for (const role of ['owner', 'member'] as const) {
        const modern = profile();
        modern.join(role, owner.key);
        expect(await hasMeshMembership()).toBe(true);
        expect(modern.writes()).toBe(0);
        await beginLeave(await deviceDirectory(), current);
        expect(await hasMeshMembership()).toBe(false);
    }
});

test('a corrupt membership marker rejects the read instead of suggesting a new network', async () => {
    const db = profile();
    Object.assign(db.join('member', owner.key), { revision: -1 });
    await expect(hasMeshMembership()).rejects.toThrow('invalid membership');
    expect(db.writes()).toBe(0);
});

test('the deprecated shortcut only appears for an existing legacy directory and never writes', async () => {
    const fresh = profile();
    expect(await hasLegacyLinks()).toBe(false);
    expect(fresh.writes()).toBe(0);
    const old = profile(peer);
    expect(await hasLegacyLinks()).toBe(true);
    expect(old.writes()).toBe(0);
    expect((await deviceDirectory()).network.role).toBe('legacy');
    const writes = old.writes();
    expect(await hasLegacyLinks()).toBe(true);
    expect(old.writes()).toBe(writes);
    for (const role of ['owner', 'member'] as const) {
        const modern = profile(peer);
        modern.join(role, owner.key);
        expect(await hasLegacyLinks()).toBe(false);
        expect(modern.writes()).toBe(0);
    }
});

test('missing membership cannot turn a modern directory into a legacy pairing', async () => {
    const db = profile({ ...owner, ownerKey: owner.key, networkId: nonce() }, member);
    expect(await hasLegacyLinks()).toBe(false);
    await expect(deviceDirectory()).rejects.toThrow('missing membership');
    await expect(removeDevice(member, current)).rejects.toThrow('missing membership');
    await expect(addDevice(otherMember, current)).rejects.toThrow('stale pairing');
    expect(db.writes()).toBe(0);
    expect(db.notices()).toEqual([]);
});

test('an existing legacy Headless pairing keeps its original secret, grants and presence updates', async () => {
    const headless = { ...peer, kind: 'headless' as const, lastSeen: 50 };
    const db = profile(headless);
    const grants = { peers: [peer], copyGrants: [{ key: peer.key, id: nonce(), sync: true as const }] };
    db.vaults.set('local', grants);
    const directory = await deviceDirectory();
    expect(directory.network.role).toBe('legacy');
    expect(directory.devices).toEqual([headless]);
    expect(await saveProposedName(headless, 'Mac mini', current)).toBe(true);
    expect((await devices())[0]).toMatchObject({ ...headless, proposedName: 'Mac mini' });
    expect(db.vaults.get('local')).toEqual(grants);
    expect(db.notices()).toEqual([]);
});

const browserKeys = await generateIdentity();
const browser = await identity(browserKeys);
const legacyNode: Device = { ...member, ...deviceNames('Archive', 'Mac mini'), kind: 'headless', lastSeen: 50 };

async function legacyProfile(...list: Device[]) {
    const db = profile(...list);
    await grantWrite(store => store.put(browserKeys, deviceKey()));
    return { db, directory: await deviceDirectory() };
}

test('upgrading a single legacy Headless link preserves grants and allows a new browser to join', async () => {
    const { db, directory } = await legacyProfile(legacyNode);
    const grants: VaultState = {
        peers: [{ ...legacyNode, scope: nonce(), grantId: nonce() }],
        copyGrants: [{ key: legacyNode.key, id: nonce(), sync: true }],
        storageGrants: [{ key: legacyNode.key, grantId: nonce(), scope: nonce(), membershipDigest: nonce() }]
    };
    db.vaults.set('local', grants);
    expect(canCreateMeshWithBackup(directory)).toBe(true);
    const phone = { ...otherMember, ownerKey: browser.publicKey, roster: true as const };
    await expect(addDevice({ ...phone, networkId: directory.network.networkId }, current, undefined,
        directory.network)).rejects.toThrow('owner required');
    await createMeshWithBackup(directory, current);
    expect(await hasLegacyLinks()).toBe(false);
    const upgraded = await deviceDirectory();
    expect(upgraded.network).toMatchObject({ phase: 'joined', role: 'owner', ownerKey: browser.publicKey,
        revision: directory.network.revision + 1 });
    expect(upgraded.network.networkId).not.toBe(directory.network.networkId);
    expect(upgraded.devices).toEqual([legacyNode]);
    expect(db.deleted).toEqual([]);
    expect(db.notices()).toEqual([]);
    expect(canCreateMeshWithBackup(upgraded)).toBe(false);
    await expect(createMeshWithBackup(directory, current)).rejects.toThrow('membership changed');
    await expect(createMeshWithBackup(upgraded, current)).rejects.toThrow('legacy Headless pairing required');
    expect(await deviceDirectory()).toEqual(upgraded);

    const added = await addDevice({ ...phone, networkId: upgraded.network.networkId }, current, undefined, upgraded.network);
    const { devices: list, network } = await deviceDirectory();
    expect(list).toEqual([legacyNode, added]);
    expect(db.vaults.get('local')).toEqual(grants);
    // An old link has no roster protocol. Never grant new members access to that node.
    const published = await publishRoster(browser, network.networkId!, network.revision, list);
    expect(published.roster.members.map(item => item.key)).toEqual([phone.key]);
    expect(published.tickets).toEqual([]);
});

test('admitting a Mesh device cannot replace the local backup or reuse its link', async () => {
    const { db, directory } = await legacyProfile(legacyNode);
    await createMeshWithBackup(directory, current);
    const before = await deviceDirectory();
    const node = { ...legacyNode, networkId: before.network.networkId, ownerKey: browser.publicKey, roster: true as const };
    await expect(addDevice({ ...node, secret: nonce() }, current, legacyNode, before.network))
        .rejects.toThrow('local backup conflict');
    await expect(addDevice({ ...node, key: otherMember.key }, current, undefined, before.network))
        .rejects.toThrow('local backup conflict');
    expect(await deviceDirectory()).toStrictEqual(before);
    expect(db.notices()).toEqual([]);
});

test('a fresh owner-approved Headless admission keeps the alias and drops only old grants', async () => {
    const { db, directory } = await legacyProfile(legacyNode);
    await createMeshWithBackup(directory, current);
    const { network } = await deviceDirectory();
    const fresh = { ...legacyNode, ...deviceNames('', 'Mini'), secret: nonce(), networkId: network.networkId,
        ownerKey: browser.publicKey, roster: true as const };
    const previous = new ArrayBuffer(7);
    db.vaults.set('vault', { peers: [legacyNode, otherMember], copyGrants: [{ key: legacyNode.key, id: nonce() }], previous });
    for (const stale of [{ ...fresh, roster: undefined }, { ...fresh, kind: 'mobile' as const },
        { ...fresh, secret: legacyNode.secret }, { ...fresh, networkId: nonce() }]) {
        await expect(addDevice(stale, current, legacyNode, network, 'admit-backup')).rejects.toThrow();
    }
    const added = await addDevice(fresh, current, legacyNode, network, 'admit-backup');
    expect(added).toMatchObject({ alias: 'Archive', name: 'Archive', roster: true, kind: 'headless' });
    expect(added.admission).toBeDefined();
    expect((await deviceDirectory()).network.revision).toBe(network.revision + 1);
    expect(await devices()).toEqual([added]);
    expect(db.vaults.get('vault')).toMatchObject({ peers: [otherMember], copyGrants: [], previous });
    await expect(addDevice(fresh, current, legacyNode, network, 'admit-backup')).rejects.toThrow();
});

// Upgrade a pre-roster pairing, then add a browser through the normal
// store APIs. Both links have live permissions on the same vault.
async function handoffWithBackup() {
    const { db, directory } = await legacyProfile(legacyNode);
    await createMeshWithBackup(directory, current);
    const { network } = await deviceDirectory();
    const successor = await identity(await generateIdentity());
    const phone = await addDevice({ ...otherMember, key: successor.publicKey, networkId: network.networkId,
        ownerKey: browser.publicKey, roster: true, kind: 'mobile' }, current, undefined, network);
    const before = await deviceDirectory();
    const published = await publishRoster(browser, network.networkId!, before.network.revision, before.devices);
    expect(await storeRoster(before, undefined, published, current)).toBe(true);
    const now = Date.now();
    const offer = makeTransferOffer(published.roster, phone.key,
        { key: browser.publicKey, name: 'Browser', admission: nonce() }, now);
    await updatePendingOffer(before, published, phone, offer.id, 'record', current, offer.expiresAt);
    const next = await acceptTransfer(successor, published.roster, offer, now);
    const transfer = await authorizeTransfer(browser, published.roster, offer, next, now);
    const vault = nonce();
    const grants = async ({ key, secret, name }: Device) => ({
        peer: { key, name, secret: await grantSecret(vault, secret), scope: vault, grantId: nonce(), confirmed: 37 },
        copy: { key, id: nonce(), sync: true as const },
        storage: { key, grantId: nonce(), scope: vault, membershipDigest: nonce() }
    });
    const backup = await grants(legacyNode), mesh = await grants(phone);
    const original = { peers: [backup.peer, mesh.peer], copyGrants: [backup.copy, mesh.copy],
        storageGrants: [backup.storage, mesh.storage], previous: new Uint8Array([1, 2, 3]).buffer };
    db.vaults.set('local', structuredClone(original));
    await saveDeviceLabel(legacyNode, { name: 'Personal backup' }, current);
    const local = (await findDevice(legacyNode.key))!;
    const previous = await storedRoster();
    expect(await commitOwnership(before, previous, browser.publicKey, transfer, current))
        .toEqual({ removed: false, revoked: [] });
    const installed = await deviceDirectory();
    const owner = installed.devices.find(device => device.key === phone.key)!;
    const { networkId, version, ownerKey } = transfer.next;
    const former = { networkId, ownerKey, roster: true as const, key: browser.publicKey,
        admission: offer.id, secret: owner.secret, name: 'Browser' };
    const changed = mock((_revoked: string[], _removed: boolean) => {});
    const link = rosterSync(browser, owner, current, changed)!;
    async function addTablet(key = otherMember.key) {
        const tablet = { ...former, key, admission: nonce(), secret: nonce(), name: 'Tablet' };
        const published = await publishRoster(successor, networkId, version + 1, [former, tablet]);
        return { tablet, roster: published.roster, message: rosterMessage(published, former) };
    }
    return { db, successor, owner, installed, transfer, local, original, mesh, backup, addTablet, link, changed };
}

test('a local Headless backup survives transfer and the next owner roster without being published', async () => {
    const { db, installed, local, original, addTablet, link, changed } = await handoffWithBackup();
    expect(installed.network.role).toBe('member');
    expect(installed.devices).toHaveLength(2);
    expect(await findDevice(local.key)).toStrictEqual(local);
    expect(db.vaults.get('local')).toStrictEqual(original);
    expect(JSON.stringify(await storedRoster())).not.toContain(local.key);
    expect(rosterSync(browser, local, current, () => {})).toBeUndefined();
    const { tablet, message, roster } = await addTablet();
    await link.receive(message, false);
    expect(changed).toHaveBeenCalledWith([], false);
    expect((await storedRoster())?.roster).toEqual(roster);
    expect(await findDevice(tablet.key)).toMatchObject({ admission: tablet.admission });
    expect(await findDevice(local.key)).toStrictEqual(local);
    expect(db.vaults.get('local')).toStrictEqual(original);
    expect(db.notices()).toEqual([]);
});

test.each(['key', 'secret'] as const)('a new roster cannot reuse a local backup %s', async field => {
    const { db, installed, local, original, addTablet, link, changed } = await handoffWithBackup();
    const { tablet, roster } = await addTablet(field === 'key' ? local.key : undefined);
    const previous = await storedRoster();
    // A public snapshot may arrive before its private introductions.
    const introductions = field === 'key' ? undefined : [{ key: tablet.key, secret: local.secret }];
    await expect(link.receive(JSON.stringify({ roster, introductions }), false)).rejects.toThrow('local backup conflict');
    expect(changed).not.toHaveBeenCalled();
    expect(await deviceDirectory()).toEqual(installed);
    expect(await storedRoster()).toEqual(previous);
    expect(db.vaults.get('local')).toStrictEqual(original);
    expect(db.notices()).toEqual([]);
});

test('a demoted owner can remove only its local backup without changing the Mesh or sending a notice', async () => {
    const { db, owner, installed, local, original, mesh } = await handoffWithBackup();
    const saved = await storedRoster();
    await expect(removeDevice({ ...legacyNode, key: owner.key, secret: owner.secret }, current))
        .rejects.toThrow('owner required');
    await removeDevice(local, current);
    expect(await deviceDirectory()).toEqual({ network: installed.network, devices: [owner] });
    expect(await storedRoster()).toEqual(saved);
    expect(db.vaults.get('local')).toStrictEqual({
        peers: [mesh.peer], copyGrants: [mesh.copy], storageGrants: [mesh.storage], previous: original.previous
    });
    expect(db.notices()).toEqual([]);
});

for (const via of ['voluntary leave', 'owner notice', 'signed roster'] as const) {
    test(via + ' preserves only the independent backup and allows a fresh Mesh after cleanup', async () => {
        const { db, owner, successor, installed, transfer, local, original, backup, link } = await handoffWithBackup();
        if (via === 'voluntary leave') {
            expect(await acknowledgeOwnership(owner, transfer.offer.id, current)).toBe(true);
        } else if (via === 'owner notice') {
            await withdraw(owner, '', current);
        } else {
            const { networkId, version } = transfer.next;
            const removed = await publishRoster(successor, networkId, version + 1, []);
            await link.receive(JSON.stringify({ roster: removed.roster }), false);
        }
        const pending = await beginLeave(await deviceDirectory(), current);
        expect(await devices()).toEqual([]);
        db.failCommit();
        await expect(finishLeave(pending, current)).rejects.toThrow();
        expect(db.vaults.get('local')).toStrictEqual(original);
        expect(db.notices()).toEqual([]);
        await finishLeave(pending, current);
        expect(db.notices().map(row => row.key)).toEqual(via === 'voluntary leave' ? [owner.key] : []);
        const remaining = await deviceDirectory();
        expect(remaining.devices).toStrictEqual([local]);
        expect(canCreateMeshWithBackup(remaining)).toBe(true);
        expect(remaining.network.revision).toBeGreaterThan(pending.revision);
        expect(await storedRoster()).toBeUndefined();
        const retained = { peers: [backup.peer], copyGrants: [backup.copy], storageGrants: [backup.storage],
            previous: original.previous };
        expect(db.vaults.get('local')).toStrictEqual(retained);
        await createMeshWithBackup(remaining, current);
        const fresh = await deviceDirectory();
        expect(fresh.network.role).toBe('owner');
        expect(fresh.network.networkId).not.toBe(installed.network.networkId);
        expect(fresh.devices).toStrictEqual([local]);
        expect(db.vaults.get('local')).toStrictEqual(retained);
    });
}

test('removing the last standalone backup detaches the browser so it can join another network', async () => {
    const { db, directory } = await legacyProfile(legacyNode);
    await removeDevice(legacyNode, current);
    const { devices, network } = await deviceDirectory();
    expect(devices).toEqual([]);
    expect(network.phase).toBe('detached');
    expect(network.revision).toBeGreaterThan(directory.network.revision);
    expect(db.notices()).toEqual([]);
    await addDevice({ ...owner, networkId: nonce(), ownerKey: owner.key, roster: true }, current, undefined, network);
    expect((await deviceDirectory()).network.role).toBe('member');
});

test('a Headless upgrade rejects missing identity, stale consent and interrupted writes without replacing the link', async () => {
    profile(legacyNode);
    const missing = await deviceDirectory();
    await expect(createMeshWithBackup(missing, current)).rejects.toThrow('existing identity required');
    expect(await deviceDirectory()).toEqual(missing);

    const { db, directory } = await legacyProfile(legacyNode);
    await expect(createMeshWithBackup(directory, () => false)).rejects.toThrow('legacy Headless pairing required');
    db.failCommit();
    await expect(createMeshWithBackup(directory, current)).rejects.toThrow();
    expect(await deviceDirectory()).toEqual(directory);
    const replacement = { ...legacyNode, secret: nonce() };
    await addDevice(replacement, current, legacyNode);
    await expect(createMeshWithBackup(directory, current)).rejects.toThrow('members changed');
    expect(await deviceDirectory()).toEqual({ ...directory, devices: [replacement] });
});

test('only a single stored Headless pairing without network authority can be upgraded', async () => {
    for (const list of [[], [member], [{ ...member, kind: 'desktop' as const }], [legacyNode, otherMember]]) {
        const { directory } = await legacyProfile(...list);
        expect(canCreateMeshWithBackup(directory)).toBe(false);
        await expect(createMeshWithBackup(directory, current)).rejects.toThrow('legacy Headless pairing required');
        await expect(createMeshWithBackup({ ...directory, devices: [legacyNode] }, current)).rejects.toThrow();
        expect(await deviceDirectory()).toEqual(directory);
    }
    for (const invalid of [{ key: browser.publicKey }, { secret: 'damaged' }]) {
        const { directory } = await legacyProfile({ ...legacyNode, ...invalid });
        await expect(createMeshWithBackup(directory, current)).rejects.toThrow('incompatible pairing');
        expect(await deviceDirectory()).toEqual(directory);
    }
    const { db, directory } = await legacyProfile(legacyNode);
    const network = db.join('member', owner.key);
    await expect(createMeshWithBackup(directory, current)).rejects.toThrow('membership changed');
    expect(await deviceDirectory()).toEqual({ ...directory, network });
});

test('a previously issued roster blocks a legacy upgrade and remains intact', async () => {
    const { directory } = await legacyProfile(legacyNode);
    const published = snapshot(nonce(), 4);
    await grantWrite(store => store.put(published, ['device-sync-roster', 1]));
    await expect(createMeshWithBackup(directory, current)).rejects.toThrow('incompatible pairing');
    expect(await deviceDirectory()).toEqual(directory);
    expect(await storedRoster()).toEqual(published);
});

test('a legacy upgrade cannot override an exit or adopt a row that acquired network metadata', async () => {
    const { directory } = await legacyProfile(legacyNode);
    const leaving = await beginLeave(directory, current);
    await expect(createMeshWithBackup(directory, current)).rejects.toThrow();
    expect((await deviceDirectory()).network.phase).toBe('leaving');
    await finishLeave(leaving, current);
    expect((await deviceDirectory()).network.phase).toBe('detached');
    for (const metadata of [{ ownerKey: owner.key }, { networkId: nonce() }, { admission: nonce() }, { roster: true as const }]) {
        const { directory: before } = await legacyProfile(legacyNode);
        const changed = { ...legacyNode, ...metadata };
        await grantWrite(store => store.put([changed], ['device-sync-devices', 1]));
        await expect(createMeshWithBackup(before, current)).rejects.toThrow();
        expect(await devices()).toEqual([changed]);
    }
});

test('the owner commits a higher revision and one durable notice for an offline peer', async () => {
    const db = profile(member, otherMember);
    const network = db.join('owner', owner.key);
    await removeDevice(member, current);
    const [notice] = db.notices();
    expect(notice).toMatchObject({ key: member.key, scope: '', address: await inbox(member, member.key) });
    expect(await deviceDirectory()).toEqual({ network: { ...network, revision: network.revision + 1 }, devices: [otherMember] });
    await expect(removeDevice(member, current)).rejects.toThrow('stale pairing');
    await clearRemoval({ ...notice, token: nonce() });
    expect(db.notices()).toEqual([notice]);
    await clearRemoval(notice);
    expect(db.notices()).toEqual([]);
    await withdraw(otherMember, '', current);
    expect(await deviceDirectory()).toEqual({ network: { ...network, revision: network.revision + 2 }, devices: [] });
    expect(db.notices()).toEqual([]);
});

for (const via of ['owner notice', 'signed roster']) {
    test(via + ' suspends the removed member without discarding pending changes or echoing an exit', async () => {
        const db = profile(owner, otherMember);
        const network = db.join('member', owner.key);
        const directory = await deviceDirectory();
        const branch = new Uint8Array([1, 2, 3]).buffer;
        const source = await prepareImport(owner, nonce());
        const copies = { peers: [{ ...owner, source, pending: branch, pendingHead: nonce(), base: branch }], previous: branch };
        db.vaults.set('received', copies);
        if (via === 'owner notice') {
            await withdraw(owner, '', current);
        } else {
            expect(await storeRoster(directory, undefined, snapshot(network.networkId!, 5), current,
                { devices: [], removed: true })).toBe(true);
        }
        const reloaded = await deviceDirectory();
        expect(reloaded.network.phase).toBe('leaving');
        expect(reloaded.devices).toEqual([]);
        expect(db.vaults.get('received')).toEqual(copies);
        await expect(withdraw(owner, '', current)).rejects.toThrow('stale pairing');
        await expect(addDevice(owner, current)).rejects.toThrow('stale pairing');
        await expect(storeRoster(directory, undefined, snapshot(network.networkId!, 6), current,
            { devices: [owner], removed: false })).rejects.toThrow('membership changed');
        const pending = await beginLeave(reloaded, current);
        await expect(finishLeave(pending, () => false)).rejects.toThrow('exit cancelled');
        expect(db.vaults.get('received')).toEqual(copies);
        expect(db.notices()).toEqual([]);
        await finishLeave(pending, current);
        expect(await receivedCopyStopped('received', source)).toBe(true);
        expect(db.vaults.get('received')).toStrictEqual({
            peers: [{ ...copies.peers[0], paused: true, removed: true }], previous: branch
        });
        expect(db.notices()).toEqual([]);
        expect((await deviceDirectory()).network.phase).toBe('detached');
        expect(await storedRoster()).toBeUndefined();
        await expect(addDevice(owner, current)).rejects.toThrow('stale pairing');
    });
}

for (const action of ['dissolve', 'leave', 'remove source'] as const) {
    test(action + ' keeps the received copy and pending branches without exchange authority', async () => {
        const db = profile(member, otherMember);
        db.join(action === 'leave' ? 'member' : 'owner', action === 'leave' ? otherMember.key : owner.key);
        const source = await prepareImport(member, nonce());
        const scope = nonce();
        const base = new Uint8Array([1, 2]).buffer;
        const pending = new Uint8Array([3, 4]).buffer;
        const peer = { ...member, source, scope, secret: await grantSecret(scope, member.secret), base, grantId: nonce() };
        const editor = { ...otherMember, editor: nonce(), pending, pendingHead: nonce(), grantId: nonce() };
        const copies = { peers: [peer, editor], previous: base };
        db.vaults.set('received', copies);
        db.vaults.set('local', { peers: [{ ...member, pending, pendingHead: nonce() }] });
        expect(await hasGrant(member, scope)).toBe(true);
        if (action === 'remove source') await removeDevice(member, current);
        else {
            const exit = await beginLeave(await deviceDirectory(), current);
            expect(db.deleted).toContainEqual([autofillNamespace]);
            db.failCommit();
            await expect(finishLeave(exit, current)).rejects.toThrow();
            expect(db.vaults.get('received')).toStrictEqual(copies);
            expect(await receivedCopyStopped('received', source)).toBe(false);
            await finishLeave(exit, current);
        }
        expect(await hasGrant(member, scope)).toBe(false);
        expect(await receivedCopyStopped('received', source)).toBe(true);
        expect(db.vaults.get('received')).toMatchObject({
            peers: [{ paused: true, removed: true, source, base }, { paused: true, pending, pendingHead: editor.pendingHead }],
            previous: base
        });
        expect(db.vaults.get('received')?.peers[0].grantId).toBeUndefined();
        expect(db.vaults.get('local')?.peers[0]).toMatchObject({ pending, paused: true, removed: true });
    });
}

test('a member leaving voluntarily notifies only the owner and can retry a failed final commit', async () => {
    const db = profile(owner, otherMember);
    db.join('member', owner.key);
    const pending = await beginLeave(await deviceDirectory(), current);
    db.failCommit();
    await expect(finishLeave(pending, current)).rejects.toThrow();
    expect(db.notices()).toEqual([]);
    const restored = await deviceDirectory();
    expect(restored.network).toEqual(pending);
    await finishLeave(await beginLeave(restored, current), current);
    expect(db.notices().map(row => row.key)).toEqual([owner.key]);
    await expect(finishLeave(pending, current)).rejects.toThrow('membership changed');
    expect(db.notices()).toHaveLength(1);
});

for (const role of ['owner', 'legacy'] as const) {
    test(role + ' departure notifies all direct pairings once and rejects a stale directory', async () => {
        const db = profile(member, otherMember);
        if (role === 'owner') db.join('owner', owner.key);
        const directory = await deviceDirectory();
        expect(directory.network.role).toBe(role);
        await expect(beginLeave({ ...directory, devices: [member] }, current)).rejects.toThrow('members changed');
        const pending = await beginLeave(directory, current);
        await finishLeave(pending, current);
        expect(db.notices().map(row => row.key)).toEqual([member.key, otherMember.key]);
        expect((await deviceDirectory()).network.phase).toBe('detached');
        await expect(beginLeave(directory, current)).rejects.toThrow('membership changed');
        expect(db.notices()).toHaveLength(2);
    });
}

test('a late roster cannot revive a removed sibling, evict the local member or replace the owner', async () => {
    const db = profile(owner, otherMember);
    const network = db.join('member', owner.key);
    const issued = snapshot(network.networkId!, 5);
    const previous = await deviceDirectory();
    expect(await storeRoster(previous, undefined, issued, current, { devices: [owner], removed: false })).toBe(true);
    const updated = await deviceDirectory();
    const stale = snapshot(network.networkId!, 4);
    expect(await storeRoster(updated, issued, stale, current, { devices: [owner, otherMember], removed: false })).toBe(false);
    expect(await storeRoster(updated, issued, stale, current, { devices: [], removed: true })).toBe(false);
    await expect(storeRoster(updated, issued, snapshot(network.networkId!, 6), current, {
        devices: [{ ...owner, secret: nonce() }], removed: false
    })).rejects.toThrow('missing owner');
    expect(await deviceDirectory()).toEqual({ network, devices: [owner] });
    expect(await storedRoster()).toEqual(issued);
});

async function ownershipChange(view: 'owner' | 'successor' | 'member') {
    const signer = async () => identity(await generateIdentity());
    const [issuer, successor, observer, backup] = await Promise.all([signer(), signer(), signer(), signer()]);
    const pin = { networkId: nonce(), ownerKey: issuer.publicKey };
    const device = (key: string, kind: Device['kind'], name: string): Device => ({
        ...pin, key, kind, roster: true, admission: nonce(), secret: nonce(), ...deviceNames('', name)
    });
    const phone = device(successor.publicKey, 'mobile', 'Phone');
    const laptop = device(observer.publicKey, 'desktop', 'Laptop');
    const node = device(backup.publicKey, 'headless', 'Archive');
    const members = [phone, laptop, node];
    const published = await publishRoster(issuer, pin.networkId, 1, members);
    const { roster } = published;
    const former = { key: pin.ownerKey, admission: nonce(), name: 'Original' };
    const offer = makeTransferOffer(roster, phone.key, former, 1_000);
    const next = await acceptTransfer(successor, roster, offer, 1_001);
    const transfer = await authorizeTransfer(issuer, roster, offer, next, 1_002);

    // Use the same public roster in all three profiles. Only the issuer
    // stores the complete set of introductions for the old directory.
    const recipient = view === 'owner' ? undefined : view === 'successor' ? phone : laptop;
    const localKey = recipient?.key ?? pin.ownerKey;
    let list = members;
    if (recipient) {
        const direct: Device = { ...pin, key: pin.ownerKey, roster: true, secret: recipient.secret, ...deviceNames('', former.name) };
        const received = await receiveRoster(pin, localKey, direct, [direct], undefined, rosterMessage(published, recipient));
        list = received!.devices;
    }
    const db = profile(...list);
    db.join(recipient ? 'member' : 'owner', pin.ownerKey, pin.networkId);
    const directory = await deviceDirectory();
    const original = recipient ? { roster, tickets: [] } : published;
    const previous = view === 'member' ? original : { ...original,
        pendingOffer: { id: offer.id, peerKey: view === 'owner' ? offer.to : offer.from, expiresAt: offer.expiresAt } };
    expect(await storeRoster(directory, undefined, previous, current, recipient ? { devices: list, removed: false } : undefined))
        .toBe(true);
    const contact = list[0];
    db.vaults.set('local', {
        peers: [{ key: contact.key, name: contact.name, secret: nonce(), grantId: nonce(), scope: nonce(), confirmed: 25 }],
        copyGrants: [{ key: contact.key, id: nonce(), sync: true }],
        storageGrants: [{ key: node.key, grantId: nonce(), scope: nonce(), membershipDigest: nonce() }],
        previous: new Uint8Array([1, 2, 3]).buffer
    });
    const vaults = structuredClone(db.vaults);
    const commit = () => commitOwnership(directory, previous, localKey, transfer, current);
    return { db, directory, previous, localKey, transfer, commit, contact, vaults, issuer, successor, observer, published, members };
}

for (const view of ['owner', 'successor', 'member'] as const) {
    test(view + ' preserves concurrent labels, presence, versions and vault grants during transfer', async () => {
        const { db, previous, transfer, commit, contact, vaults } = await ownershipChange(view);
        await saveDeviceLabel(contact, { name: 'Personal' }, current);
        await recordDeviceActivity(list => {
            const active = list.find(device => device.key === contact.key)!;
            active.lastSeen = 1_003;
            active.reportedVersion = '0.5.0-beta.7';
            active.reportedMeshVersion = '0.1.0';
            return true;
        });
        const before = await devices();
        expect(await commit()).toEqual({ removed: false, revoked: [] });
        const { next } = transfer;
        const reloaded = await deviceDirectory({ includeRosterVersion: true });
        expect(reloaded.network).toEqual({ phase: 'joined', networkId: next.networkId, revision: next.version,
            ownerKey: next.ownerKey, role: view === 'successor' ? 'owner' : 'member' });
        expect(reloaded.rosterVersion).toBe(next.version);
        expect(reloaded.devices.find(device => device.key === contact.key)).toMatchObject({
            alias: 'Personal', lastSeen: 1_003, reportedVersion: '0.5.0-beta.7', reportedMeshVersion: '0.1.0'
        });
        expect(reloaded.devices).toHaveLength(before.length);
        for (const device of before) {
            const updated = reloaded.devices.find(peer => peer.key === device.key)!;
            const expected = { ...device, ownerKey: next.ownerKey };
            if (device.key === next.ownerKey) delete expected.admission;
            else expected.admission = next.members.find(member => member.key === device.key)!.admission;
            expect(updated).toStrictEqual(expected);
        }
        const saved = await storedRoster();
        expect(saved?.roster).toEqual(next);
        expect(saved?.tickets).toEqual([]);
        expect(saved?.awaitingReceipt).toBe(view === 'owner' ? transfer.offer.id : undefined);
        expect(saved?.transfers).toEqual([{ transfer, ...(view === 'owner' && {
            prior: { roster: previous.roster, tickets: previous.tickets }
        }) }]);
        expect(saved?.inherited).toEqual(view === 'successor' ? next.members.map(member => member.admission) : undefined);
        expect(db.vaults).toEqual(vaults);
        expect(db.notices()).toEqual([]);
        // Restricted clients cannot inherit approval from the previous network owner.
        expect(db.deleted).toEqual([[autofillNamespace]]);
        await expect(commit()).rejects.toThrow('membership changed');
        expect(await storedRoster()).toEqual(saved);
    });
}

test('a forwarded handoff waits for the former owner to supply a missing sibling link', async () => {
    const { observer, previous, transfer, directory, published, members } = await ownershipChange('member');
    const [phone, laptop, archive] = members;
    // The laptop learned the public roster from the phone, but went offline
    // before the former owner could introduce it to the archive.
    const partial = directory.devices.filter(peer => peer.key !== archive.key);
    const db = profile(...partial);
    db.join('member', transfer.offer.from, transfer.offer.networkId);
    const before = await deviceDirectory();
    expect(await storeRoster(before, undefined, previous, current, { devices: partial, removed: false })).toBe(true);
    const ownership = new OwnershipExchange(current, () => {}, () => {});
    const changed = mock(() => {});
    const link = (key: string) => rosterSync(observer, partial.find(peer => peer.key === key)!, current, changed, ownership)!;
    const forwarded = { ownership: 'commit', transfer };
    await link(phone.key).receive(JSON.stringify(forwarded), true);
    expect(changed).not.toHaveBeenCalled();
    expect(await deviceDirectory()).toEqual(before);
    expect(await storedRoster()).toEqual(previous);

    const direct = link(transfer.offer.from);
    expect(JSON.parse((await direct.send(true))!).ownerKey).toBe(transfer.offer.from);
    const { introductions } = JSON.parse(rosterMessage(published, laptop));
    await direct.receive(JSON.stringify({ ...forwarded, introductions }), true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect((await storedRoster())?.roster).toEqual(transfer.next);
    const installed = await deviceDirectory();
    expect(installed.network.ownerKey).toBe(phone.key);
    expect(installed.devices).toHaveLength(3);
    const expected = directory.devices.find(peer => peer.key === archive.key)!;
    expect(installed.devices.find(peer => peer.key === archive.key)).toEqual({ ...expected, ownerKey: phone.key });
});

test('a newer roster in another tab wins even when the membership revision and links are unchanged', async () => {
    const { issuer, members, published, directory, previous, commit, db, vaults } = await ownershipChange('successor');
    const { roster } = await publishRoster(issuer, published.roster.networkId, 2, members, published);
    const newer = { roster, tickets: [] };
    expect(await storeRoster(directory, previous, newer, current, { devices: directory.devices, removed: false })).toBe(true);
    await expect(commit()).rejects.toThrow('members changed');
    expect(await deviceDirectory()).toEqual(directory);
    expect(await storedRoster()).toEqual(newer);
    expect(db.vaults).toEqual(vaults);
});

test('a late introduction in the same roster cannot be lost to a stale ownership commit', async () => {
    const { db, directory, previous, localKey, transfer, vaults } = await ownershipChange('member');
    // The other tab learned the public roster before the direct introduction.
    const stale = { ...directory, devices: directory.devices.filter(device => device.kind !== 'headless') };
    await expect(commitOwnership(stale, previous, localKey, transfer, current)).rejects.toThrow('members changed');
    expect(await deviceDirectory()).toEqual(directory);
    expect(await storedRoster()).toEqual(previous);
    expect(db.vaults).toEqual(vaults);
    expect(db.deleted).toEqual([]);
});

test('a failed ownership write rolls back the directory, role, roster and forwarding record together', async () => {
    const { db, directory, previous, commit, vaults } = await ownershipChange('owner');
    db.failCommit();
    await expect(commit()).rejects.toThrow();
    expect(await deviceDirectory()).toEqual(directory);
    expect(await storedRoster()).toEqual(previous);
    expect(db.vaults).toEqual(vaults);
    expect(db.deleted).toEqual([]);
    expect(await commit()).toEqual({ removed: false, revoked: [] });
    expect((await storedRoster())?.transfers).toHaveLength(1);
});

test('only a committed receipt from the current successor enables voluntary departure', async () => {
    const { db, commit, transfer, vaults } = await ownershipChange('owner');
    await commit();
    const directory = await deviceDirectory();
    const { id, to } = transfer.offer;
    const successor = directory.devices.find(device => device.key === to)!;
    const other = directory.devices.find(device => device.key !== to)!;
    const saved = await storedRoster();
    expect(saved?.awaitingReceipt).toBe(id);
    await expect(beginLeave(directory, current)).rejects.toThrow('ownership transfer pending');
    expect(await acknowledgeOwnership(other, id, current)).toBe(false);
    expect(await acknowledgeOwnership(successor, nonce(), current)).toBe(false);
    await expect(acknowledgeOwnership({ ...successor, secret: nonce() }, id, current)).rejects.toThrow('stale pairing');
    await expect(acknowledgeOwnership(successor, id, () => false)).rejects.toThrow('stale session');
    db.failCommit();
    await expect(acknowledgeOwnership(successor, id, current)).rejects.toThrow();
    expect(await storedRoster()).toEqual(saved);
    expect(await acknowledgeOwnership(successor, id, current)).toBe(true);
    expect(await acknowledgeOwnership(successor, id, current)).toBe(false);
    const confirmed = await storedRoster();
    expect(confirmed?.awaitingReceipt).toBeUndefined();
    expect(confirmed?.transfers).toEqual(saved?.transfers);
    expect(await deviceDirectory()).toEqual(directory);
    expect(db.vaults).toEqual(vaults);
    expect((await beginLeave(directory, current)).phase).toBe('leaving');
});

for (const via of ['owner notice', 'signed roster']) {
    test(via + ' allows a removed former owner to finish cleanup even if the receipt never arrived', async () => {
        const { db, commit, transfer, vaults, successor } = await ownershipChange('owner');
        await commit();
        const directory = await deviceDirectory();
        const saved = await storedRoster();
        expect(saved?.awaitingReceipt).toBe(transfer.offer.id);
        if (via === 'owner notice') {
            const active = directory.devices.find(device => device.key === successor.publicKey)!;
            await withdraw(active, '', current);
        } else {
            const { networkId, version } = transfer.next;
            const updated = await publishRoster(successor, networkId, version + 1, []);
            expect(await storeRoster(directory, saved, updated, current, { devices: [], removed: true })).toBe(true);
        }
        const reloaded = await deviceDirectory();
        expect(reloaded.network.phase).toBe('leaving');
        expect(reloaded.devices).toEqual([]);
        const pending = await beginLeave(reloaded, current);
        expect(db.vaults).toEqual(vaults);
        await finishLeave(pending, current);
        expect((await deviceDirectory()).network.phase).toBe('detached');
        expect(await storedRoster()).toBeUndefined();
        expect(db.notices()).toEqual([]);
    });
}

test('an invalid authorization, mismatched local role or cancelled session cannot change ownership', async () => {
    const { db, directory, previous, localKey, transfer, vaults } = await ownershipChange('owner');
    const writes = db.writes();
    const invalid = { ...transfer, signature: transfer.next.signature };
    await expect(commitOwnership(directory, previous, localKey, invalid, current)).rejects.toThrow('signature');
    await expect(commitOwnership(directory, previous, transfer.offer.to, transfer, current)).rejects.toThrow('invalid owner');
    await expect(commitOwnership(directory, previous, localKey, transfer, () => false)).rejects.toThrow('stale transfer');
    expect(db.writes()).toBe(writes);
    expect(await deviceDirectory()).toEqual(directory);
    expect(await storedRoster()).toEqual(previous);
    expect(db.vaults).toEqual(vaults);
    expect(db.notices()).toEqual([]);
});

async function grantWrite(edit: (store: IDBObjectStore, read: ReturnType<typeof requestReader>) => void) {
    await new Promise<void>((resolve, reject) => {
        const tx = io.db!.transaction('files', 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || Error('grant write aborted'));
        edit(tx.objectStore('files'), requestReader(() => {}, error => { reject(error); tx.abort(); }));
    });
}

test('delivery reads the committed token after re-enrollment, replacement and late acknowledgements', async () => {
    const db = profile(peer);
    const grant = { ...peer, scope: nonce() };
    const record: VaultState = { peers: [{ ...grant }] };
    const stop = () => grantWrite(store => stopGrants(store, 'file', record, grant.scope));
    await stop();
    const [old] = db.notices();
    expect(await isCurrentRemoval(old)).toBe(true);
    await grantWrite(store => enablePeer(record, store, grant));
    expect(await isCurrentRemoval(old)).toBe(false);
    await stop();
    const [next] = db.notices();
    expect(await isCurrentRemoval(old)).toBe(false);
    await clearRemoval(old);
    expect(await isCurrentRemoval(next)).toBe(true);
    await clearRemoval(next);
    expect(await isCurrentRemoval(next)).toBe(false);
});

test('a withdrawal before first unlock preserves the copy but disables only its stale grant', async () => {
    const db = profile(peer, tablet);
    const scope = nonce(), id = nonce(), bytes = new Uint8Array([1, 2, 3]).buffer;
    const grant = { ...peer, scope, secret: await grantSecret(scope, peer.secret) };
    const first = await prepareImport(peer, id);
    const install = async (source: typeof first, file: string) => {
        const record: VaultState = { peers: [] };
        await grantWrite((store, read) => {
            const imported = enablePeer(record, store, grant);
            seedBase(imported, bytes, 'original');
            trackImportedPeer(store, read, file, record, imported, source);
            store.put(record, vaultStateKey(file));
        });
        return (await state(file)).peers[0];
    };
    await withdraw(tablet, scope, current);
    await withdraw(peer, nonce(), current);
    db.failCommit();
    await expect(withdraw(peer, scope, current)).rejects.toThrow();
    expect((await install(first, 'unaffected')).paused).toBeUndefined();
    expect(await withdraw(peer, scope, current)).toBeUndefined();
    const stopped = await install(first, 'delayed');
    expect(stopped).toMatchObject({ paused: true, removed: true, head: 'original', base: bytes });
    expect(stopped.confirmed).toBeUndefined();
    expect(await receivedCopyStopped('delayed', first)).toBe(true);
    expect(await receivedCopyStopped('unaffected', first)).toBe(false);
    expect(await receivedCopyStopped('delayed', { ...first, id: nonce() })).toBe(false);
    expect(await devices()).toEqual([peer, tablet]);
    const fresh = await prepareImport(peer, id);
    expect(fresh).toEqual(first);
    expect((await install(fresh, 'fresh')).paused).toBeUndefined();
    expect((await withdrawals(peer.key)).has(scope)).toBe(true);
    await withdraw(peer, '', current);
    expect((await withdrawals(peer.key)).size).toBe(0);
});

test.each(['owner', 'member'] as const)('%s renews Headless access only after dispatching the signed roster', async view => {
    const { issuer, observer, published, directory, members, contact } = await ownershipChange(view);
    const me = view === 'owner' ? issuer : observer;
    const node = directory.devices.find(device => device.kind === 'headless')!;
    const sent = mock((_signature: string) => {});
    const changed = mock(() => {});
    let active = true;
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    const channel = rosterSync(me, node, () => active, changed, exchange, undefined, sent)!;
    const first = JSON.parse((await channel.send(true))!);
    expect(JSON.parse(first.message).roster).toEqual(published.roster);
    expect(sent).not.toHaveBeenCalled();
    channel.sent();
    expect(sent).toHaveBeenCalledWith(published.roster.signature);

    const newcomer = { ...members[0], key: (await identity(await generateIdentity())).publicKey,
        admission: nonce(), secret: nonce() };
    if (view === 'owner') {
        await addDevice(newcomer, current, undefined, directory.network);
    } else {
        const next = await publishRoster(issuer, published.roster.networkId, published.roster.version + 1,
            [...members, newcomer], published);
        const ownerLink = rosterSync(me, contact, current, changed)!;
        const recipient = members.find(member => member.key === me.publicKey)!;
        await ownerLink.receive(rosterMessage(next, recipient), false);
        expect(changed).toHaveBeenCalledWith([], false);
    }
    const next = JSON.parse((await channel.send(true))!);
    const snapshot = (await storedRoster())!.roster;
    expect(snapshot.signature).not.toBe(published.roster.signature);
    expect(JSON.parse(next.message).roster).toEqual(snapshot);
    expect(sent).toHaveBeenCalledTimes(1);
    channel.sent();
    expect(sent).toHaveBeenLastCalledWith(snapshot.signature);
    expect(sent).toHaveBeenCalledTimes(2);
    await channel.send(false);
    active = false;
    channel.sent();
    expect(sent).toHaveBeenCalledTimes(2);
});

test('only a matching Headless installation receipt clears delivery and retries are bounded per roster', async () => {
    const { issuer, directory, members, previous } = await ownershipChange('owner');
    const node = members.find(peer => peer.kind === 'headless')!;
    const refresh = mock(() => {});
    const pending = mock((_value: boolean) => {});
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    let active = true;
    const link = rosterSync(issuer, node, () => active, () => {}, exchange, refresh, undefined, pending)!;
    const report = (version: number, installedRoster?: unknown, ownerKey = issuer.publicKey) =>
        link.receive(JSON.stringify({ ownership: 'sync', ownerKey, version, installedRoster }), true);
    const first = previous.roster.signature;
    jest.useFakeTimers();
    try {
        const packet = JSON.parse((await link.send(true))!);
        link.sent();
        await report(1); // Older Headless.
        await report(1, true);
        await report(1, '', node.key);
        expect(pending).not.toHaveBeenCalledWith(true);
        await report(1, '');
        expect(pending).toHaveBeenLastCalledWith(true);
        await report(1, '0'.repeat(128));
        await report(0, first);
        expect(pending).toHaveBeenLastCalledWith(true);
        await report(1, '');
        refresh.mockClear();
        jest.advanceTimersByTime(5000);
        expect(refresh).toHaveBeenCalledTimes(1);
        const retry = await link.send(true);
        expect(JSON.parse(retry!)).toEqual({ ...packet, retryIntroductions: true });
        link.sent();
        await report(1, '');
        jest.advanceTimersByTime(60_000);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(await link.send(true)).toBe(retry);
        await report(1, first);
        expect(pending).toHaveBeenLastCalledWith(false);
        await report(1, '');
        expect(pending).toHaveBeenLastCalledWith(false);

        const newcomer = { ...members[0], key: (await identity(await generateIdentity())).publicKey,
            admission: nonce(), secret: nonce() };
        await addDevice(newcomer, current, undefined, directory.network);
        const next = JSON.parse((await link.send(true))!);
        expect(next.retryIntroductions).toBeUndefined();
        expect(pending).toHaveBeenLastCalledWith(false);
        link.sent();
        expect(pending).toHaveBeenLastCalledWith(true);
        await report(1, first);
        await report(2, first);
        expect(pending).toHaveBeenLastCalledWith(true);
        await report(2, JSON.parse(next.message).roster.signature);
        expect(pending).toHaveBeenLastCalledWith(false);
        refresh.mockClear();
        jest.advanceTimersByTime(60_000);
        expect(refresh).not.toHaveBeenCalled();

        await removeDevice(newcomer, current);
        await link.send(true);
        link.sent();
        expect(pending).toHaveBeenLastCalledWith(true);
        active = false;
        jest.advanceTimersByTime(60_000);
        expect(refresh).not.toHaveBeenCalled();
    } finally {
        jest.useRealTimers();
    }
});

test.each(['owner', 'member'] as const)('a %s ignores installation hints outside an owner-to-Headless link', async view => {
    const { issuer, observer, directory, contact, previous } = await ownershipChange(view);
    const me = view === 'owner' ? issuer : observer;
    const peer = view === 'owner' ? contact : directory.devices.find(item => item.kind === 'headless')!;
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    const pending = mock((_value: boolean) => {});
    const link = rosterSync(me, peer, current, () => {}, exchange, undefined, undefined, pending)!;
    await link.send(true);
    link.sent();
    await link.receive(JSON.stringify({ ownership: 'sync', ownerKey: issuer.publicKey,
        version: previous.roster.version, installedRoster: '' }), true);
    expect(pending).not.toHaveBeenCalledWith(true);
});

test('a device form is a local display hint and never changes the role, roster or backup type', async () => {
    const { db, issuer, contact, members, previous, directory } = await ownershipChange('owner');
    const changed = mock(() => {});
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    const link = rosterSync(issuer, contact, current, changed, exchange)!;
    const packet = { ownership: 'sync', ownerKey: issuer.publicKey, version: previous.roster.version };
    expect(JSON.parse((await link.send(true))!).form).toBe('desktop');
    const writes = db.writes();
    const report = (form: unknown) => link.receive(JSON.stringify({ ...packet, form }), true);
    await report('tablet');
    await Bun.sleep(0);
    expect(await findDevice(contact.key)).toEqual({ ...contact, reportedForm: 'tablet' });
    expect(changed).toHaveBeenCalledWith([], false, true);
    for (const form of ['tablet', undefined, 'headless', 'unknown', {}]) await report(form);
    const backup = members.find(peer => peer.kind === 'headless')!;
    const node = rosterSync(issuer, backup, current, changed, exchange)!;
    await node.receive(JSON.stringify({ ...packet, form: 'desktop' }), true);
    await Bun.sleep(0);
    expect(await findDevice(backup.key)).toEqual(backup);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(db.writes()).toBe(writes + 1);
    expect((await deviceDirectory()).network).toEqual(directory.network);
    expect(await storedRoster()).toEqual(previous);
});

test('a tab opened before acceptance cannot leave while another tab is awaiting the owner decision', async () => {
    const { db, directory, contact, previous, transfer, vaults } = await ownershipChange('successor');
    const { id, from } = transfer.offer;
    await updatePendingOffer(directory, previous, contact, id, 'withdraw', current);
    const tab = await deviceDirectory({ includeRosterVersion: true });
    const snapshot = (await storedRoster())!;
    expect(tab.pendingOwnership).toBeUndefined();
    const expiresAt = Date.now() + 60_000;
    const record = () => updatePendingOffer(directory, snapshot, contact, id, 'record', current, expiresAt);
    db.failCommit();
    await expect(record()).rejects.toThrow();
    expect(await storedRoster()).toEqual(snapshot);
    await record();
    await record();
    await expect(updatePendingOffer(tab, snapshot, contact, nonce(), 'record', current, expiresAt))
        .rejects.toThrow('another offer is pending');
    await expect(beginLeave(tab, current)).rejects.toThrow('ownership transfer pending');
    expect((await deviceDirectory({ includeRosterVersion: true })).pendingOwnership).toBe(from);
    expect((await storedRoster())?.pendingOffer).toEqual({ id, peerKey: from, expiresAt });
    expect(await deviceDirectory()).toEqual(directory);
    expect(db.vaults).toEqual(vaults);
});

test('an early recovery request or a second tab cannot replace a live offer', async () => {
    const { issuer, contact, directory, previous } = await ownershipChange('owner');
    const id = nonce();
    const expiresAt = Date.now() + 60_000;
    await updatePendingOffer(directory, previous, contact, id, 'record', current, expiresAt);
    const active = (await storedRoster())!;
    expect(active.pendingOffer).toEqual({ id, peerKey: contact.key, expiresAt });
    await expect(updatePendingOffer(directory, active, contact, nonce(), 'record', current, expiresAt))
        .rejects.toThrow('another offer is pending');
    const sender = new OwnershipExchange(current, () => {}, () => {});
    const link = rosterSync(issuer, contact, current, () => {}, sender)!;
    await link.receive(JSON.stringify({ ownership: 'sync', ownerKey: issuer.publicKey,
        version: active.roster.version, resolving: id }), true);
    expect(JSON.parse((await link.send(true))!).ownership).toBe('sync');
    expect(await storedRoster()).toEqual(active);
});

// The two profiles have distinct IndexedDB snapshots and the same pairing.
// Switch the cache only between completed operations. Both links are fresh,
// with no in-memory offer left over from the interrupted confirmation.
async function interruptedOwnership() {
    const { issuer, successor, contact, published, members, transfer, db, vaults } = await ownershipChange('successor');
    const { from, to, networkId, id } = transfer.offer;
    const recipientDb = io.db!;
    const recipient = new OwnershipExchange(current, () => {}, () => {});
    const recipientLink = rosterSync(successor, contact, current, () => {}, recipient)!;
    const phone = members.find(device => device.key === to)!;
    const source = profile(...members);
    source.join('owner', from, networkId);
    const issuerDb = io.db!;
    const directory = await deviceDirectory();
    const pending = { ...published, pendingOffer: { id, peerKey: to, expiresAt: transfer.offer.expiresAt } };
    expect(await storeRoster(directory, undefined, pending, current)).toBe(true);
    const commit = () => commitOwnership(directory, pending, from, transfer, current);
    const sender = new OwnershipExchange(current, () => {}, () => {});
    const senderLink = rosterSync(issuer, phone, current, () => {}, sender)!;
    async function reconnect() {
        io.db = recipientDb;
        const query = (await recipientLink.send(true))!;
        expect(JSON.parse(query)).toMatchObject({ ownership: 'sync', ownerKey: from, resolving: id });
        expect(recipient.state).toEqual({ kind: 'accepted', peerKey: from });
        io.db = issuerDb;
        await senderLink.receive(query, true);
        return (await senderLink.send(true))!;
    }
    return { issuerDb, recipientDb, sender, recipient, senderLink, recipientLink, transfer, commit, reconnect, db, vaults };
}

test('recovery withdraws an uncommitted offer before replying and a delayed owner commit cannot revive it', async () => {
    const { recipientDb, recipient, recipientLink, transfer, commit, reconnect, db, vaults } = await interruptedOwnership();
    const { from, id, expiresAt } = transfer.offer;
    const answer = await reconnect();
    expect(JSON.parse(answer)).toEqual({ ownership: 'withdrawn', id });
    expect((await storedRoster())?.pendingOffer).toBeUndefined();
    await expect(commit()).rejects.toThrow('offer no longer pending');
    expect((await deviceDirectory()).network).toMatchObject({ role: 'owner', ownerKey: from });
    expect((await storedRoster())?.transfers).toBeUndefined();

    io.db = recipientDb;
    await recipientLink.receive(JSON.stringify({ ownership: 'withdrawn', id: nonce() }), true);
    expect((await storedRoster())?.pendingOffer).toEqual({ id, peerKey: from, expiresAt });
    db.failCommit();
    await expect(recipientLink.receive(answer, true)).rejects.toThrow();
    expect(recipient.state?.kind).toBe('accepted');
    expect((await storedRoster())?.pendingOffer).toEqual({ id, peerKey: from, expiresAt });
    await recipientLink.receive(answer, true);
    expect(recipient.state).toEqual({ kind: 'declined', peerKey: from });
    expect((await storedRoster())?.pendingOffer).toBeUndefined();
    await expect(recipientLink.receive(JSON.stringify({ ownership: 'commit', transfer }), true))
        .rejects.toThrow('offer no longer pending');
    const restored = await deviceDirectory({ includeRosterVersion: true });
    expect(restored.pendingOwnership).toBeUndefined();
    expect(restored.network).toMatchObject({ role: 'member', ownerKey: from });
    expect(db.vaults).toEqual(vaults);
    expect((await beginLeave(restored, current)).phase).toBe('leaving');
});

test('a reconnect after owner demotion replays the committed decision and returns a durable successor receipt', async () => {
    const { issuerDb, recipientDb, sender, recipient, senderLink, recipientLink,
        transfer, commit, reconnect, db, vaults } = await interruptedOwnership();
    const { id, from, to } = transfer.offer;
    expect(await commit()).toEqual({ revoked: [], removed: false });
    const answer = await reconnect();
    expect(JSON.parse(answer)).toMatchObject({ ownership: 'commit', transfer });
    expect(sender.state).toEqual({ kind: 'accepted', peerKey: to });
    expect((await storedRoster())?.awaitingReceipt).toBe(id);
    await expect(beginLeave(await deviceDirectory(), current)).rejects.toThrow('ownership transfer pending');

    io.db = recipientDb;
    await recipientLink.receive(answer, true);
    expect(recipient.state).toEqual({ kind: 'complete', peerKey: from });
    expect((await deviceDirectory()).network).toMatchObject({ role: 'owner', ownerKey: to });
    const installed = await storedRoster();
    expect(installed?.pendingOffer).toBeUndefined();
    expect(installed?.roster).toEqual(transfer.next);
    expect(installed?.transfers).toEqual([{ transfer }]);
    expect(db.vaults).toEqual(vaults);
    const receipt = (await recipientLink.send(true))!;
    expect(JSON.parse(receipt)).toMatchObject({ ownership: 'sync', ownerKey: to, receipt: id });

    io.db = issuerDb;
    await senderLink.receive(receipt, true);
    expect(sender.state).toEqual({ kind: 'complete', peerKey: to });
    expect((await storedRoster())?.awaitingReceipt).toBeUndefined();
    const restored = await deviceDirectory({ includeRosterVersion: true });
    expect(restored.pendingOwnership).toBeUndefined();
    expect(restored.network).toMatchObject({ role: 'member', ownerKey: to });
});

// Each role owns a separate directory and durable queue. Switch the browser
// cache only between completed transactions, as in the transfer tests above.
function joinProfiles() {
    const pin = { networkId: nonce(), ownerKey: owner.key };
    const inviter: Device = { ...member, ...pin, roster: true, admission: nonce() };
    const host: Device = { ...owner, ...pin, roster: true, secret: inviter.secret };
    const request = { ...pin, inviterKey: inviter.key, applicantKey: otherMember.key, applicantName: 'Phone',
        secret: nonce(), expiresAt: Date.now() + 60_000 };
    function view(...devices: Device[]) {
        const db = profile(...devices);
        const cache = io.db!;
        return { ...db, select() { io.db = cache; } };
    }
    const applicantView = view();
    const memberView = view(host);
    memberView.join('member', owner.key, pin.networkId);
    const ownerView = view(inviter);
    ownerView.join('owner', owner.key, pin.networkId);
    return { pin, request, inviter, host, applicantView, memberView, ownerView };
}

async function connectProfile() {
    const pin = { networkId: nonce(), ownerKey: browser.publicKey };
    const inviter: Device = { ...member, ...pin, roster: true, admission: nonce() };
    const applicant: Device = { ...otherMember, ...pin, roster: true };
    const network = profile(inviter).join('owner', pin.ownerKey, pin.networkId);
    const published = await publishRoster(browser, pin.networkId, network.revision, [inviter]);
    await grantWrite(store => store.put(published, ['device-sync-roster', 1]));
    const key = localKey(pin.networkId, pin.ownerKey, pin.ownerKey);
    const admissions = new ConnectMembers(browser, () => ({ network, devices: [inviter] }));
    const lease = await admissions.admit({ ...pin, clientKey: applicant.key, admission: nonce(), origin: testOrigin },
        new AbortController().signal);
    const registration = { member: lease.member, secret: nonce(), providers: [] };
    admissions.close();
    return { pin, inviter, applicant, network, key, next: { ...await localState(key), clients: [registration] } };
}

test('a restricted browser cannot be paired directly or admitted via a member until revoked', async () => {
    const { pin, inviter, applicant, network, key, next } = await connectProfile();
    const request = { ...pin, inviterKey: inviter.key, applicantKey: applicant.key, applicantName: applicant.name,
        secret: nonce(), expiresAt: Date.now() + 60_000 };
    await receiveJoinRequest(request, inviter, current);
    const [decision] = await readJoinEntries();
    await decideJoin(decision, true, current);

    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.assign(globalThis, { window: new EventTarget() });
    try {
        await commitAccess(key, browser, [inviter], next, current);
        const saved = await localState(key);
        expect(saved.clients).toEqual(next.clients);
        await expect(addDevice(applicant, current, undefined, network)).rejects.toThrow('Restricted Connect browser');
        await expect(admitApplicant(decision, current)).rejects.toThrow('Restricted Connect browser');
        expect(await deviceDirectory()).toEqual({ network, devices: [inviter] });
        expect(await readJoinEntries()).toMatchObject([{ status: 'approved' }]);
        expect(await localState(key)).toEqual(saved);
        await commitAccess(key, browser, [inviter], { ...saved, clients: [] }, current);
        await admitApplicant(decision, current);
        expect((await devices()).map(d => d.key)).toEqual([inviter.key, applicant.key]);
    } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
    }
});

test('a device admitted while signing Connect packets cannot also become a restricted browser', async () => {
    const { inviter, applicant, network, key, next } = await connectProfile();
    const before = await localState(key);
    await expect(commitAccess(key, { ...browser, async sign(data) {
        await addDevice(applicant, current, undefined, network);
        return browser.sign(data);
    } }, [inviter], next, current)).rejects.toThrow('Dedicated Connect key required');
    expect((await devices()).map(d => d.key)).toEqual([inviter.key, applicant.key]);
    expect(await localState(key)).toEqual(before);
});

test('an exit during Connect signing cannot resurrect restricted access for a retired network', async () => {
    const { inviter, key, next } = await connectProfile();
    const before = await localState(key);
    await expect(commitAccess(key, { ...browser, async sign(data) {
        await beginLeave(await deviceDirectory(), current);
        return browser.sign(data);
    } }, [inviter], next, current)).rejects.toThrow('Stale Connect network');
    expect((await deviceDirectory()).network.phase).toBe('leaving');
    expect(await localState(key)).toEqual(before);
});

test('a member forwards a request, only the owner admits it, and the applicant installs only the owner', async () => {
    const { pin, request, inviter, host, applicantView, memberView, ownerView } = joinProfiles();
    memberView.select();
    await saveJoinRequest(request, inviter.key, current);
    const [sent] = await readJoinEntries();
    expect(sent).toMatchObject({ request, role: 'inviter', status: 'pending' });
    await expect(decideJoin(sent, true, current)).rejects.toThrow('not awaiting approval');
    await expect(admitApplicant(sent, current)).rejects.toThrow('not owner');

    applicantView.select();
    await saveJoinRequest(request, request.applicantKey, current);
    const [waiting] = await readJoinEntries();
    expect(waiting).toMatchObject({ request, role: 'applicant', status: 'pending' });
    expect((await deviceDirectory()).network.phase).toBe('detached');
    await expect(receiveDecision(waiting, { secret: request.secret, name: host.name }, current))
        .rejects.toThrow('invalid device link');
    expect(await devices()).toEqual([]);

    ownerView.select();
    const before = await deviceDirectory();
    const grants: VaultState = { peers: [{ ...inviter, grantId: nonce() }] };
    ownerView.vaults.set('private', grants);
    expect(await receiveJoinRequest(sent.request, inviter, current)).toBe('pending');
    expect(await receiveJoinRequest(sent.request, inviter, current)).toBe('pending');
    const [decision] = await readJoinEntries();
    expect(decision).toMatchObject({ request, role: 'owner', status: 'pending' });
    await expect(admitApplicant(decision, current)).rejects.toThrow('approval required');
    await decideJoin(decision, true, current);
    await expect(decideJoin(decision, false, current)).rejects.toThrow('not awaiting approval');
    expect(await deviceDirectory()).toEqual(before);
    const secret = await admitApplicant(decision, current);
    expect(secret).not.toBe(request.secret);
    expect(await admitApplicant(decision, current)).toBe(secret);
    const after = await deviceDirectory();
    expect(after.network.revision).toBe(before.network.revision + 1);
    expect(after.devices).toHaveLength(2);
    expect(after.devices[1]).toMatchObject({ ...pin, roster: true, secret, key: request.applicantKey,
        ...deviceNames('', request.applicantName) });
    expect(after.devices[1].admission).toMatch(/^[0-9a-f]{64}$/);
    expect(ownerView.vaults.get('private')).toEqual(grants);
    await deliveredJoin(decision, current);
    expect(await receiveJoinRequest(request, inviter, current)).toBe('admitted');
    expect(await readJoinEntries()).toEqual([]);
    expect(await readJoinEntries({ includeDelivered: true })).toMatchObject([{ request, status: 'admitted' }]);

    applicantView.select();
    const result = { secret, name: host.name };
    await receiveDecision(waiting, result, current);
    expect(await readJoinEntries()).toEqual([]);
    await expect(receiveDecision(waiting, result, current)).rejects.toThrow('stale join request');
    expect((await deviceDirectory()).network).toMatchObject({ ...pin, phase: 'joined', role: 'member' });
    expect(await devices()).toEqual([{ ...host, secret, ...deviceNames('', host.name) }]);
    expect(applicantView.vaults.size).toBe(0);

    memberView.select();
    await acknowledgeJoinRequest(request.secret, 'pending', host, current);
    expect((await readJoinEntries())[0].status).toBe('delivered');
    await expect(cancelJoin(sent, current)).rejects.toThrow('cannot cancel');
    await acknowledgeJoinRequest(request.secret, 'admitted', host, current);
    await acknowledgeJoinRequest(request.secret, 'pending', host, current);
    expect((await readJoinEntries())[0].status).toBe('approved');
    expect(await devices()).toEqual([host]);
});

test('declines survive repeat delivery and cannot be changed into an admission', async () => {
    const { request, inviter, ownerView, applicantView } = joinProfiles();
    ownerView.select();
    await receiveJoinRequest(request, inviter, current);
    const [decision] = await readJoinEntries();
    await decideJoin(decision, false, current);
    await expect(admitApplicant(decision, current)).rejects.toThrow('approval required');
    await deliveredJoin(decision, current);
    expect(await receiveJoinRequest(request, inviter, current)).toBe('declined');
    expect(await readJoinEntries()).toEqual([]);
    expect(await devices()).toEqual([inviter]);

    applicantView.select();
    await saveJoinRequest(request, request.applicantKey, current);
    const [waiting] = await readJoinEntries();
    await receiveDecision(waiting, undefined, current);
    expect((await readJoinEntries())[0].status).toBe('declined');
    await expect(receiveDecision(waiting, { secret: nonce(), name: 'Desktop' }, current)).rejects.toThrow('not waiting');
    await cancelJoin(waiting, current);
    expect(await readJoinEntries()).toEqual([]);
    expect((await deviceDirectory()).network.phase).toBe('detached');
});

test('approval and application both expire without changing the directory', async () => {
    const { request, inviter, ownerView, applicantView } = joinProfiles();
    applicantView.select();
    await saveJoinRequest(request, request.applicantKey, current);
    const [waiting] = await readJoinEntries();
    ownerView.select();
    await receiveJoinRequest(request, inviter, current);
    const [decision] = await readJoinEntries();
    await decideJoin(decision, true, current);
    try {
        setSystemTime(request.expiresAt);
        await expect(admitApplicant(decision, current)).rejects.toThrow('stale join request');
        expect(await readJoinEntries()).toEqual([]);
        expect(await devices()).toEqual([inviter]);
        applicantView.select();
        await expect(receiveDecision(waiting, { secret: nonce(), name: 'Desktop' }, current))
            .rejects.toThrow('stale join request');
        expect(await readJoinEntries()).toEqual([]);
        expect(await devices()).toEqual([]);
    } finally { setSystemTime(); }
});

test('a stale pairing, changed request or wrong role cannot authorize a join', async () => {
    const { request, host, inviter, memberView, ownerView } = joinProfiles();
    ownerView.select();
    await expect(saveJoinRequest(request, owner.key, current)).rejects.toThrow('wrong endpoint');
    await expect(receiveJoinRequest(request, inviter, () => false)).rejects.toThrow('stale request');
    for (const stale of [{ ...inviter, secret: nonce() }, { ...inviter, admission: nonce() }, host]) {
        await expect(receiveJoinRequest(request, stale, current)).rejects.toThrow('stale inviter');
    }
    await expect(receiveJoinRequest({ ...request, networkId: nonce() }, inviter, current))
        .rejects.toThrow('stale membership');
    expect(await readJoinEntries()).toEqual([]);
    await receiveJoinRequest(request, inviter, current);
    await expect(receiveJoinRequest({ ...request, applicantName: 'Changed' }, inviter, current))
        .rejects.toThrow('request changed');
    await expect(receiveJoinRequest({ ...request, secret: nonce() }, inviter, current))
        .rejects.toThrow('duplicate or full queue');
    expect(await readJoinEntries()).toHaveLength(1);

    memberView.select();
    await saveJoinRequest(request, inviter.key, current);
    await expect(acknowledgeJoinRequest(request.secret, 'approved', { ...host, secret: nonce() }, current))
        .rejects.toThrow('stale owner');
    expect((await readJoinEntries())[0].status).toBe('pending');
});

test('the request limit counts distinct applicants but retries require no extra slot', async () => {
    const { request, inviter, ownerView } = joinProfiles();
    ownerView.select();
    const next = () => ({ ...request, secret: nonce(), applicantKey: '04' + nonce() + nonce() });
    await receiveJoinRequest(request, inviter, current);
    for (let i = 1; i < maxRequestsPerMember; i++) await receiveJoinRequest(next(), inviter, current);
    expect(await receiveJoinRequest(request, inviter, current)).toBe('pending');
    await expect(receiveJoinRequest(next(), inviter, current)).rejects.toThrow('duplicate or full queue');
    expect(await readJoinEntries()).toHaveLength(maxRequestsPerMember);
});

test.each(['leave', 'replace inviter', 'remove inviter'])('stale approval is discarded after %s', async action => {
    const { request, inviter, ownerView } = joinProfiles();
    ownerView.select();
    await receiveJoinRequest(request, inviter, current);
    const [decision] = await readJoinEntries();
    await decideJoin(decision, true, current);
    const directory = await deviceDirectory();
    if (action === 'leave') await beginLeave(directory, current);
    else if (action === 'replace inviter') {
        await addDevice({ ...inviter, secret: nonce() }, current, inviter, directory.network);
    } else await removeDevice(inviter, current);
    await expect(admitApplicant(decision, current)).rejects.toThrow('stale join request');
    expect(await readJoinEntries()).toEqual([]);
    expect(await findDevice(request.applicantKey)).toBeUndefined();
});

test('removal before the receipt prevents an earlier admission retry from reinstalling the applicant', async () => {
    const { request, inviter, ownerView } = joinProfiles();
    ownerView.select();
    await receiveJoinRequest(request, inviter, current);
    const [entry] = await readJoinEntries();
    await decideJoin(entry, true, current);
    await admitApplicant(entry, current);
    await removeDevice((await findDevice(request.applicantKey))!, current);
    await expect(admitApplicant(entry, current)).rejects.toThrow();
    expect(await receiveJoinRequest(request, inviter, current)).toBe('declined');
    expect(await readJoinEntries()).toEqual([]);
    expect(await devices()).toEqual([inviter]);
});

test('joining another Mesh retires the pending application before a delayed decision arrives', async () => {
    const { request, applicantView } = joinProfiles();
    applicantView.select();
    await saveJoinRequest(request, request.applicantKey, current);
    const [entry] = await readJoinEntries();
    const replacement = { ...member, ownerKey: member.key, networkId: nonce(), roster: true as const };
    await addDevice(replacement, current, undefined, (await deviceDirectory()).network);
    await expect(receiveDecision(entry, { secret: nonce(), name: 'Desktop' }, current))
        .rejects.toThrow('stale join request');
    expect(await readJoinEntries()).toEqual([]);
    expect(await devices()).toEqual([replacement]);
});

test('a failed commit rolls back the link, revision and queue together without a notification', async () => {
    const { request, inviter, host, ownerView, applicantView } = joinProfiles();
    ownerView.select();
    await receiveJoinRequest(request, inviter, current);
    const [entry] = await readJoinEntries();
    await decideJoin(entry, true, current);
    const original = await deviceDirectory();
    const changed = mock(() => {});
    const stop = watchJoinRequests(changed);
    try {
        ownerView.failCommit();
        await expect(admitApplicant(entry, current)).rejects.toThrow();
        expect(await deviceDirectory()).toEqual(original);
        expect((await readJoinEntries())[0].status).toBe('approved');
        expect(changed).not.toHaveBeenCalled();
        const secret = await admitApplicant(entry, current);
        expect(changed).toHaveBeenCalledTimes(1);
        applicantView.select();
        await saveJoinRequest(request, request.applicantKey, current);
        const [waiting] = await readJoinEntries();
        const result = { secret, name: host.name };
        changed.mockClear();
        applicantView.failCommit();
        await expect(receiveDecision(waiting, result, current)).rejects.toThrow();
        expect(await devices()).toEqual([]);
        expect((await deviceDirectory()).network.phase).toBe('detached');
        expect(await readJoinEntries()).toEqual([waiting]);
        expect(changed).not.toHaveBeenCalled();
        await receiveDecision(waiting, result, current);
        expect(changed).toHaveBeenCalledTimes(1);
    } finally { stop(); }
});

test('signed browser details are opt-in, durable and independent of the roster and grants', async () => {
    const { rosterClient, signClientProfile, verifyClientProfile } = await import('@keewebx/mesh');
    const { recordPeerProfile } = await import('../client-profiles');
    const { readLocalProfile, commitLocalProfile } = await import('../store');
    const { issuer, successor, observer, contact, previous, directory, db, vaults, commit } = await ownershipChange('owner');
    const { roster } = previous;
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    const channel = () => rosterSync(issuer, contact, current, () => {}, exchange)!;
    const link = channel();
    const legacy = JSON.parse((await link.send(false))!);
    expect(legacy.profileProtocol).toBeUndefined();
    const first = JSON.parse((await link.send(true))!);
    expect(first.profileProtocol).toBe(1);
    expect(first.profile).toBeUndefined();
    const cursor = { ownership: 'sync', ownerKey: issuer.publicKey, version: roster.version, profileProtocol: 1 };
    await link.receive(JSON.stringify(cursor), true);
    const sent = JSON.parse((await link.send(true))!);
    const owner = rosterClient(roster, issuer.publicKey);
    const signed = await verifyClientProfile(sent.profile, owner);
    expect(signed.revision).toBe(1);
    expect(signed.clientType).toBe('web');
    expect(await readLocalProfile()).toEqual(signed);
    expect(await commitLocalProfile(undefined, signed, roster.signature, current)).toBe(false);
    const reconnect = channel();
    await reconnect.receive(JSON.stringify(cursor), true);
    expect(JSON.parse((await reconnect.send(true))!).profile).toEqual(signed);
    const details = { clientType: 'pwa', name: 'New label', version: null, capabilities: [], vapidPublicKey: null } as const;
    const client = rosterClient(roster, contact.key);
    const update = await signClientProfile(successor, client, 2, details);
    const another = await signClientProfile(observer, rosterClient(roster, observer.publicKey), 3, details);
    const older = await signClientProfile(successor, client, 1, details);
    await expect(recordPeerProfile(contact, roster, roster, another, current)).rejects.toThrow();
    expect(await recordPeerProfile(contact, roster, roster, update, () => false)).toBe(false);
    expect(await recordPeerProfile({ ...contact, secret: nonce() }, roster, roster, update, current)).toBe(false);
    await link.receive(JSON.stringify({ ...cursor, profile: update }), true);
    for (let n = 0; n < 50 && !(await findDevice(contact.key))?.reportedProfile; n++) await Bun.sleep(5);
    expect(await recordPeerProfile(contact, roster, roster, older, current)).toBe(false);
    expect(await recordPeerProfile(contact, roster, roster, update, current)).toBe(false);
    await link.receive(JSON.stringify({ ...cursor, profile: { ...update, role: 'owner' } }), true);
    expect(await findDevice(contact.key)).toEqual({ ...contact, reportedProfile: update });
    expect((await deviceDirectory()).network).toEqual(directory.network);
    expect(await storedRoster()).toEqual(previous);
    expect(db.vaults).toEqual(vaults);

    expect(await commit()).toEqual({ removed: false, revoked: [] });
    expect(await readLocalProfile()).toBeUndefined();
    expect((await findDevice(contact.key))?.reportedProfile).toBeUndefined();
    expect(await commitLocalProfile(undefined, signed, roster.signature, current)).toBe(false);
    expect(await recordPeerProfile(contact, roster, roster, update, current)).toBe(false);
    expect(db.vaults).toEqual(vaults);
});

test('two introduced browsers relay original signed updates with both owner and Headless offline', async () => {
    const { authorizeProfileRelay, rosterClient, signClientProfile } = await import('@keewebx/mesh');
    const { issuer, successor, observer, previous, directory, db, vaults, commit } = await ownershipChange('member');
    const { roster } = previous;
    const peer = directory.devices.find(row => row.key === successor.publicKey)!;
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    const connect = () => rosterSync(observer, peer, current, () => {}, exchange)!;
    const link = connect();
    const cursor = { ownership: 'sync', ownerKey: issuer.publicKey, version: roster.version, profileGossip: 1 };
    const revisions = new Array(roster.members.length + 1).fill(0);
    const packet = (...updates: unknown[]) => JSON.stringify({ ...cursor,
        profileDelta: { roster: roster.signature, revisions, updates } });
    const owner = rosterClient(roster, issuer.publicKey);
    const create = async (revision: number, name: string) => authorizeProfileRelay(issuer, roster, await signClientProfile(issuer, owner, revision, {
        clientType: 'web', name, version: null, capabilities: [], vapidPublicKey: null
    }));
    const update = await create(4, 'Signed while online');
    await link.receive(packet(update), true);
    expect((await findDevice(issuer.publicKey))?.reportedProfile).toEqual(update.profile);
    const reconnect = connect();
    await reconnect.receive(packet(), true);
    const forwarded = JSON.parse((await reconnect.send(true))!).profileDelta;
    expect(forwarded.updates).toContainEqual(update);
    expect(forwarded.updates.some((row: { profile: { clientKey: string } }) => row.profile.clientKey === peer.key)).toBe(false);
    revisions[0] = 4;
    await reconnect.receive(packet(await create(3, 'Out of order')), true);
    await reconnect.receive(packet(await create(4, 'Fork')), true);
    await reconnect.receive(packet({ ...update, revision: 5 }), true);
    expect((await findDevice(issuer.publicKey))?.reportedProfile).toEqual(update.profile);
    expect(JSON.parse((await reconnect.send(true))!).profileDelta.updates).not.toContainEqual(update);
    expect(await storedRoster()).toEqual(previous);
    expect(db.vaults).toEqual(vaults);
    expect(await commit()).toEqual({ removed: false, revoked: [] });
    await reconnect.receive(packet(update), true);
    expect((await findDevice(issuer.publicKey))?.reportedProfile).toBeUndefined();
});

test('private subscription fields travel only on the current, negotiated Headless link', async () => {
    const { headlessSubscriptions } = await import('../headless-subscriptions');
    const { observer, previous, directory, issuer, successor } = await ownershipChange('member');
    const { roster } = previous;
    const node = directory.devices.find(peer => peer.kind === 'headless')!;
    const sibling = directory.devices.find(peer => peer.key === successor.publicKey)!;
    const exchange = new OwnershipExchange(current, () => {}, () => {});
    const channel = (peer: Device) => rosterSync(observer, peer, current, () => {}, exchange)!;
    const backup = channel(node), browser = channel(sibling);
    const cursor = { ownership: 'sync', ownerKey: issuer.publicKey, version: roster.version, profileGossip: 1 };
    const profileDelta = { roster: roster.signature, revisions: new Array(roster.members.length + 1).fill(0), updates: [] };
    const pushSubscription = { vapidPublicKey: (await identity(await generateIdentity())).publicKey,
        endpoint: 'https://web.push.apple.com/test_fixture_00000000' };
    const packet = { ...cursor, profileDelta, pushKey: pushSubscription.vapidPublicKey, pushReceipt: nonce() };
    const sent = mock(async (_peer: Device) => ({ pushSubscription }));
    const received = mock(async (_peer: Device) => true);
    const original = { ...headlessSubscriptions };
    try {
        Object.assign(headlessSubscriptions, { send: sent, receive: received });
        expect(await backup.send(true)).not.toContain(pushSubscription.endpoint);
        await browser.receive(JSON.stringify(packet), true);
        await backup.receive(JSON.stringify({ ...packet, profileDelta: { ...profileDelta, roster: nonce() } }), true);
        expect(received).not.toHaveBeenCalled();
        expect(await backup.send(true)).not.toContain(pushSubscription.endpoint);
        await backup.receive(JSON.stringify(packet), true);
        expect(received).toHaveBeenCalledTimes(1);
        expect(received.mock.calls[0][0].key).toBe(node.key);
        const result = JSON.parse((await backup.send(true))!);
        expect(result.pushSubscription).toEqual(pushSubscription);
        expect(JSON.stringify(result.profileDelta)).not.toContain(pushSubscription.endpoint);
        expect(await browser.send(true)).not.toContain(pushSubscription.endpoint);
        expect(sent).toHaveBeenCalledTimes(1);
        expect(sent.mock.calls[0][0].key).toBe(node.key);
        await backup.receive(JSON.stringify({ ...packet, pushKey: issuer.publicKey }), true);
        expect(await backup.send(true)).not.toContain(pushSubscription.endpoint);
        expect(JSON.stringify(await devices())).not.toContain(pushSubscription.endpoint);
        expect(JSON.stringify(await storedRoster())).not.toContain(pushSubscription.endpoint);
    } finally {
        Object.assign(headlessSubscriptions, original);
    }
});
