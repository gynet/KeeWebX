import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { generateIdentity, hash, identity, isDigest, nonce } from '@keewebx/crypto';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import { signRevision } from '@keewebx/sync/revision';
import { vaultStateKey } from '../records';
import type { Device, Peer, VaultState } from '../store';
import { activityStore, type Activity } from '../revisions/activity';
import { decodeHistory, encodeHistory } from '../revisions/activity-sharing';

// Keep the real grant checks, manifest codec and activity journal. Only the
// IndexedDB backing store is in memory. Requests see a private transaction
// snapshot and an aborted write never reaches the next transaction.
let data: Map<string, unknown>;
let beforeWrite: (() => void) | undefined;
const key = (id: IDBValidKey) => JSON.stringify(id);
function transaction(_table: string, mode: IDBTransactionMode) {
    if (mode === 'readwrite') {
        beforeWrite?.();
        beforeWrite = undefined;
    }
    const staged = new Map(data);
    const steps: (() => void)[] = [];
    const request = (value: unknown) => {
        const req = { result: structuredClone(value), onsuccess() {} };
        steps.push(() => req.onsuccess());
        return req;
    };
    let aborted = false;
    const tx = Object.assign(new EventTarget(), {
        db, oncomplete() {}, onabort() {},
        abort() { aborted = true; this.onabort(); },
        objectStore: () => ({
            transaction: tx,
            get: (id: IDBValidKey) => request(staged.get(key(id))),
            getKey: (id: IDBValidKey) => request(staged.has(key(id)) ? id : undefined),
            put: (value: unknown, id: IDBValidKey) => staged.set(key(id), structuredClone(value)),
            delete: (id: IDBValidKey) => staged.delete(key(id))
        })
    });
    queueMicrotask(() => {
        while (!aborted && steps.length) steps.shift()!();
        if (aborted) return;
        if (mode === 'readwrite') data = staged;
        tx.dispatchEvent(new Event('complete'));
        tx.oncomplete();
    });
    return tx;
}
const db = { name: 'activity-port', transaction } as unknown as IDBDatabase;
const io = {
    db, initDb: (done: () => void) => done(),
    beginTransaction: (mode: IDBTransactionMode) => transaction('files', mode)
};
mock.module('storage', () => ({ Storage: { cache: { io } } }));
if (!globalThis.indexedDB) {
    Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true, value: { cmp: (a: string, b: string) => a.localeCompare(b) }
    });
    afterAll(() => { Reflect.deleteProperty(globalThis, 'indexedDB'); });
}
const { activityPort, selectHistory } = await import('../revisions/activity-port');
const { grantSecret, state } = await import('../store');

const fileId = 'local', root = nonce(), vaultId = nonce(), networkId = nonce();
const author = await identity(await generateIdentity());
const device: Device = {
    name: 'Tablet', kind: 'mobile', key: (await identity(await generateIdentity())).publicKey,
    ownerKey: author.publicKey, networkId, roster: true, admission: nonce(), secret: nonce()
};
const node: Device = { ...device, key: nonce(), secret: nonce(), name: 'Archive', kind: 'headless' };
const id = await offerId(device, root);
const source = { id, owner: await ownerTag(device, id) };
const payloads = [4, 3, 2, 1].map(n => new Uint8Array([n]).buffer);
const heads = await Promise.all(payloads.map(hash));
const origin = await signRevision(author, { vaultId, parents: [], timestamp: 123 }, payloads[0]);
const rows: Activity[] = heads.slice(0, -1).map((head, i) => ({
    head, prior: heads[i + 1], recorded: 100 - i, size: 1, kind: 'edit', origin: i === 0 ? origin : undefined
}));
const link: Peer = {
    key: device.key, name: device.name, secret: await grantSecret(vaultId, device.secret),
    scope: vaultId, grantId: nonce(), head: heads[0], confirmed: 100
};
const grant = { key: device.key, id, sync: true } as const;
const current = () => {};
const options = { fileId, root, vaultId, device, link, current };
const journal = activityStore(fileId, vaultId);
const select = (enabled: boolean) => selectHistory(fileId, root, vaultId, enabled, current);
const manifest = encodeHistory(vaultId, rows);

function directory(...list: Device[]) {
    data.set(key(['device-sync-devices', 1]), list);
}
function save(record: VaultState) {
    data.set(key(vaultStateKey(fileId)), record);
}
beforeEach(() => {
    beforeWrite = undefined;
    data = new Map([[key(fileId), payloads[0]]]);
    directory(device);
    save({ peers: [link], copyGrants: [grant] });
});
async function publish() {
    const port = activityPort(options)!;
    await journal.include(db, rows, current, current, { head: heads[1], bytes: payloads[1] });
    await select(true);
    const offer = await port.offer();
    if (!offer) throw Error('expected a history offer');
    return { port, offer };
}
function receive() {
    save({ peers: [{ ...link, source }] });
    return activityPort({ ...options, source })!;
}

test('opt-in needs a shared vault with an editor and the full roster, but withdrawal needs no roster', async () => {
    expect(activityPort({ ...options, device: node })).toBeUndefined();
    expect(activityPort({ ...options, device: { ...device, roster: undefined } })).toBeUndefined();
    directory(node);
    await expect(select(true)).rejects.toThrow();
    directory(device, node);
    await expect(select(true)).rejects.toThrow();
    expect((await state(fileId)).historyShare).toBeUndefined();
    const backup = { ...link, key: node.key, secret: await grantSecret(vaultId, node.secret) };
    const backupGrant = { ...grant, key: node.key, id: await offerId(node, root) };
    save({ peers: [link, backup], copyGrants: [grant, backupGrant] });
    await select(true);
    const share = (await state(fileId)).historyShare!;
    expect(share).toMatchObject({ vaultId, networkId });
    expect(isDigest(share.id)).toBe(true);
    directory();
    await select(false);
    expect(await state(fileId)).toEqual({ peers: [link, backup], copyGrants: [grant, backupGrant] });
});

test('a new admission in another tab between reading the roster and enabling history aborts the write', async () => {
    beforeWrite = () => directory({ ...device, admission: nonce() });
    await expect(select(true)).rejects.toThrow();
    expect((await state(fileId)).historyShare).toBeUndefined();
});

test('a new member joining during opt-in requires reviewing the expanded roster', async () => {
    beforeWrite = () => directory(device, node);
    await expect(select(true)).rejects.toThrow('stale roster');
    expect((await state(fileId)).historyShare).toBeUndefined();
});

test('only a contiguous journal starting at the confirmed head can be served', async () => {
    const port = activityPort(options)!;
    await journal.include(db, [rows[0], rows[2]], current, current);
    expect(await port.offer()).toBeUndefined();
    await select(true);
    const offer = (await port.offer())!;
    await offer.authorize();
    expect(await decodeHistory(vaultId, heads[0], offer.manifest)).toEqual([{ ...rows[0], kind: 'receive' }]);
    expect(await port.provide(heads[0])).toBeUndefined();
    expect(await port.provide(heads[3])).toBeUndefined();
    expect(await port.missing(manifest)).toEqual([]);
    const record = await state(fileId);
    save({ ...record, peers: [{ ...link, head: heads[1] }] });
    expect(await port.offer()).toBeUndefined();
});

test('revoking and re-enabling history cannot revive an offer or an already queued payload', async () => {
    const { port, offer } = await publish();
    await offer.authorize();
    const copy = (await port.provide(heads[1]))!;
    expect(copy.bytes).toEqual(payloads[1]);
    await copy.authorize();
    await select(false);
    await expect(offer.authorize()).rejects.toThrow();
    await expect(port.provide(heads[1])).rejects.toThrow();
    await select(true);
    await expect(copy.authorize()).rejects.toThrow();
    await (await port.offer())!.authorize();
});

test('a different admission, pairing, grant or confirmed head invalidates an outstanding offer', async () => {
    const { offer } = await publish();
    for (const change of [{ admission: nonce() }, { secret: nonce() }, { roster: undefined }]) {
        directory({ ...device, ...change });
        await expect(offer.authorize()).rejects.toThrow();
    }
    directory(device);
    const record = await state(fileId);
    for (const change of [{ grantId: nonce() }, { head: nonce() }, { paused: true }]) {
        save({ ...record, peers: [{ ...link, ...change }] });
        await expect(offer.authorize()).rejects.toThrow();
    }
    save({ ...record, copyGrants: [] });
    await expect(offer.authorize()).rejects.toThrow();
});

test('a received vault cannot opt in or relay history, even with stale owner permissions', async () => {
    const { port } = await publish();
    expect(await activityPort({ ...options, source })!.offer()).toBeUndefined();
    save({ ...await state(fileId), peers: [{ ...link, source }] });
    await expect(select(true)).rejects.toThrow();
    expect(await port.offer()).toBeUndefined();
});

test('the recipient checks the original owner, offer, vault, confirmed head and attribution', async () => {
    const port = receive();
    for (const wrong of [{ ...source, id: nonce() }, { ...source, owner: nonce() }]) {
        await expect(activityPort({ ...options, source: wrong })!.missing(manifest)).rejects.toThrow();
    }
    await expect(port.missing(encodeHistory(nonce(), rows))).rejects.toThrow();
    await expect(port.missing(encodeHistory(vaultId, rows.slice(1)))).rejects.toThrow();
    const altered = { ...origin, timestamp: origin.timestamp + 1 };
    await expect(port.missing(encodeHistory(vaultId, [{ ...rows[0], origin: altered }]))).rejects.toThrow();
    for (const change of [{ source: undefined }, { source: { ...source, id: nonce() } }, { grantId: nonce() }]) {
        save({ peers: [{ ...link, source, ...change }] });
        await expect(port.missing(manifest)).rejects.toThrow();
    }
    expect(await journal.has(db, current)).toBe(false);
});

test('after a skipped sync the receiver fills each missing predecessor in order and keeps a readable prefix', async () => {
    const port = receive();
    // Replacing this single jump with the first row prunes the oldest payload.
    // It needs to be fetched again when the last predecessor is installed.
    await journal.include(db, [{ ...rows[0], prior: heads[3], origin: undefined, kind: 'receive' }],
        current, current, { head: heads[3], bytes: payloads[3] });
    expect(await port.missing(manifest)).toEqual(heads.slice(1));
    await expect(port.accept(heads[2], payloads[2])).rejects.toThrow();
    for (let i = 1; i < heads.length; i++) {
        await port.accept(heads[i], payloads[i]);
        const installed = await journal.list(db, current);
        expect(installed).toEqual(rows.slice(0, i).map(row => ({ ...row, kind: 'receive' })));
        expect((await journal.read(db, heads[i], current)).bytes).toEqual(payloads[i]);
    }
    expect(await port.missing(manifest)).toEqual([]);
});

test('a failed predecessor cannot be skipped by sending the next one in the same batch', async () => {
    const port = receive();
    await port.missing(manifest);
    await expect(port.accept(heads[1], payloads[2])).rejects.toThrow();
    await expect(port.accept(heads[2], payloads[2])).rejects.toThrow();
    expect(await journal.has(db, current)).toBe(false);
    expect(await port.missing(manifest)).toEqual(heads.slice(1));
});

test('recheck the recipient grant, pairing and confirmation at write time', async () => {
    for (const change of [{ grantId: nonce() }, { removed: true }, { head: nonce() }, { source: undefined }]) {
        const port = receive();
        expect(await port.missing(manifest)).toEqual(heads.slice(1));
        save({ peers: [{ ...link, source, ...change }] });
        await expect(port.accept(heads[1], payloads[1])).rejects.toThrow();
    }
    for (const change of [{ secret: nonce() }, { admission: nonce() }, { roster: undefined }]) {
        directory(device);
        const port = receive();
        await port.missing(manifest);
        beforeWrite = () => directory({ ...device, ...change });
        await expect(port.accept(heads[1], payloads[1])).rejects.toThrow();
    }
    expect(await journal.has(db, current)).toBe(false);
});
