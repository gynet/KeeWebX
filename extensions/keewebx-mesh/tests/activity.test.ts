import { afterAll, expect, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import type { Peer } from '../store';
import { vaultStateKey } from '../records';
import { prepareLocalRevision } from '../revisions/local-save';
import { activityLimit, activityStore, authoredVersion, retainActivity, tracksActivity, type Activity } from '../revisions/activity';
import { fileTransaction } from '../revisions/transaction';

const file = 'browser-copy';
const vault = nonce();
const current = () => {};
const bytes = (n: number) => new Uint8Array([n]).buffer;
const version = (size: number, recorded = 1): Activity => ({
    kind: 'edit', head: nonce(), prior: nonce(), size, recorded
});

test('activity follows this vault’s active sharing relationship, including a received copy', () => {
    const peer: Peer = { name: 'Phone', key: nonce(), secret: nonce(), scope: vault };
    expect(tracksActivity(undefined, vault)).toBe(false);
    expect(tracksActivity({ peers: [], copyGrants: [{ key: peer.key, id: nonce() }] }, vault)).toBe(false);
    for (const edit of [{ paused: true }, { removed: true }, { awaitingConsent: true }, { scope: nonce() }]) {
        expect(tracksActivity({ peers: [{ ...peer, ...edit }] }, vault)).toBe(false);
    }
    expect(tracksActivity({ peers: [peer] }, vault)).toBe(true);
    const received = { ...peer, source: { owner: nonce(), id: nonce() } };
    expect(tracksActivity({ peers: [{ ...peer, scope: nonce() }, received] }, vault)).toBe(true);
});

test('retain the newest 50 commits in insertion order despite clock rollback or timestamp ties', () => {
    const previous = Array.from({ length: 50 }, (_, i) => version(1, 10 + i));
    const next = version(1, 10);
    const kept = retainActivity(previous, next);
    expect(kept).toHaveLength(50);
    expect(kept).toEqual([next, ...previous.slice(0, 49)]);
    expect(previous).toHaveLength(50);
});

test('the 64 MiB limit preserves a contiguous suffix, never skipping over a large version', () => {
    const limit = 64 * 1024 * 1024;
    const next = version(2), previous = version(limit - 2);
    expect(retainActivity([previous, version(1)], next)).toEqual([next, previous]);
    expect(retainActivity([version(limit - 1), version(1)], next)).toEqual([next]);
    expect(retainActivity([], version(limit + 1))).toEqual([]);
});

// The transaction helper compares only the primary file's string key here.
if (!globalThis.indexedDB) {
    Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true, value: { cmp: (a: string, b: string) => a.localeCompare(b) }
    });
    afterAll(() => { Reflect.deleteProperty(globalThis, 'indexedDB'); });
}

// Exercise the actual request and complete listeners. A failed transaction
// discards staged writes and never fires the follow-up archive callback.
function fixture() {
    const history = activityStore(file, vault);
    let values = new Map<string, unknown>([[JSON.stringify(file), bytes(0)]]);
    let failIn = Infinity;
    const db = {
        transaction(_name: string, mode: IDBTransactionMode) {
            const staged = new Map(values);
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
                    getKey(key: string) { return request(staged.has(JSON.stringify(key)) ? key : undefined); },
                    get(key: IDBValidKey) { return request(staged.get(JSON.stringify(key))); },
                    put(value: unknown, key: IDBValidKey) { staged.set(JSON.stringify(key), structuredClone(value)); },
                    delete(key: IDBValidKey) { staged.delete(JSON.stringify(key)); }
                })
            });
            queueMicrotask(() => {
                while (!aborted && steps.length) steps.shift()!();
                if (aborted) return;
                if (mode === 'readwrite') {
                    if (--failIn === 0) return tx.abort();
                    values = staged;
                }
                tx.dispatchEvent(new Event('complete'));
                tx.oncomplete();
            });
            return tx;
        }
    } as unknown as IDBDatabase;
    async function save(from: number, to: number, origin?: Activity['origin']) {
        const prior = await hash(bytes(from));
        const head = await hash(bytes(to));
        await fileTransaction<void>(db, file, 'readwrite', current, operation => {
            operation.store.put(bytes(to), file);
            history.append(operation, bytes(from), { prior, head, kind: origin ? 'receive' : 'edit', origin });
            operation.finish();
        });
    }
    return { db, history, save, failWrite(n: number) { failIn = n; } };
}

test('an identical save does nothing, returning to earlier bytes is a new version', async () => {
    const { db, history, save } = fixture();
    await save(0, 0);
    expect(await history.has(db, current)).toBe(false);
    await save(0, 1);
    await save(1, 1);
    await save(1, 0);
    const a = await hash(bytes(0)), b = await hash(bytes(1));
    const rows = await history.list(db, current);
    expect(rows.map(row => [row.prior, row.head])).toEqual([[b, a], [a, b]]);
    expect(rows[0].recorded).toBeGreaterThan(0);
    expect(rows[0].size).toBe(1);
    expect((await history.read(db, b, current)).bytes).toEqual(bytes(1));
    const other = activityStore(file, nonce());
    expect(await other.has(db, current)).toBe(false);
    await expect(other.read(db, b, current)).rejects.toThrow('version unavailable');
    await expect(activityStore('missing', vault).list(db, current)).rejects.toThrow('file no longer stored');
});

test('rollback discards the event, but a failed archive leaves the committed edit readable', async () => {
    const { db, history, save, failWrite } = fixture();
    failWrite(1);
    await expect(save(0, 1)).rejects.toThrow();
    expect(await history.has(db, current)).toBe(false);
    failWrite(2);
    await save(0, 2);
    expect(await history.list(db, current)).toHaveLength(1);
    await expect(history.read(db, await hash(bytes(0)), current)).rejects.toThrow('version unavailable');
    expect((await history.read(db, await hash(bytes(2)), current)).bytes).toEqual(bytes(2));
});

test('retention removes the expired payload without losing a still referenced prior', async () => {
    const { db, history, save } = fixture();
    await save(0, 1);
    await save(1, 0);
    await save(0, 2);
    for (let i = 2; i < activityLimit; i++) await save(i, i + 1);
    expect(await history.list(db, current)).toHaveLength(activityLimit);
    expect((await history.read(db, await hash(bytes(0)), current)).bytes).toEqual(bytes(0));
    await save(activityLimit, activityLimit + 1);
    await expect(history.read(db, await hash(bytes(1)), current)).rejects.toThrow('version unavailable');
    expect((await history.read(db, await hash(bytes(0)), current)).bytes).toEqual(bytes(0));
});

test('an origin belongs only to matching content and scope, and only the current origin is forwarded', async () => {
    const { db, history, save } = fixture();
    const device = await identity(await generateIdentity());
    const author = async () => device;
    const original = await authoredVersion(vault, bytes(1), author);
    expect(original.deviceId).toBe(device.publicKey);
    expect(original.parents).toEqual([]);
    await save(0, 1, original);
    expect(await history.origin(db, original.contentHash, current)).toEqual(original);
    await save(1, 2, original);
    expect(await history.origin(db, original.contentHash, current)).toBeUndefined();
    expect(await history.origin(db, await hash(bytes(2)), current)).toBeUndefined();
    await save(2, 3, await authoredVersion(nonce(), bytes(3), author));
    await save(3, 4, { ...await authoredVersion(vault, bytes(4), author), timestamp: 0 });
    const rows = await history.list(db, current);
    expect(rows.map(row => row.origin)).toEqual([undefined, undefined, undefined, original]);
    expect(rows.every(row => row.kind === 'receive')).toBe(true);
});

test('a failed optional author lookup keeps an unattributed edit but cannot authorize publication', async () => {
    const { db, history } = fixture();
    const peer: Peer = { name: 'Tablet', key: nonce(), secret: nonce(), scope: vault };
    const grant = { key: peer.key, scope: vault, grantId: nonce() };
    const share = (publish: boolean) =>
        fileTransaction<void>(db, file, 'readwrite', current, ({ store, finish }) => {
            store.put({ peers: [peer], storageGrants: publish ? [grant] : [] }, vaultStateKey(file));
            finish();
        });
    const prepare = async (from: number, to: number) => prepareLocalRevision({
        db, fileId: file, vaultId: vault, current, bytes: bytes(to), opened: await hash(bytes(from)),
        author: async () => { throw Error('identity unavailable'); }
    });
    await share(false);
    const write = await prepare(0, 1);
    if (!write) throw Error('missing local write');
    await fileTransaction<void>(db, file, 'readwrite', current, ({ store, finish }) => {
        write(store, () => store.transaction.abort());
        store.put(bytes(1), file);
        finish();
    });
    const rows = await history.list(db, current);
    expect(rows).toHaveLength(1);
    expect(rows[0].origin).toBeUndefined();
    expect(rows[0].head).toBe(await hash(bytes(1)));
    expect((await history.read(db, rows[0].prior, current)).bytes).toEqual(bytes(0));
    await share(true);
    await expect(prepare(1, 2)).rejects.toThrow('identity unavailable');
    expect((await history.read(db, rows[0].head, current)).bytes).toEqual(bytes(1));
});

test('a received vault records local edits without publishing, and rechecks sharing at commit time', async () => {
    const { db, history } = fixture();
    const device = await identity(await generateIdentity());
    const peer: Peer = {
        name: 'Phone', key: nonce(), secret: nonce(), scope: vault, source: { owner: nonce(), id: nonce() }
    };
    const grant = { key: peer.key, scope: vault, grantId: nonce() };
    function share(paused: boolean) {
        return fileTransaction<void>(db, file, 'readwrite', current, ({ store, finish }) => {
            // An older grant on a reused file ID cannot authorize publishing a received vault.
            store.put({ peers: [{ ...peer, paused }], storageGrants: [grant] }, vaultStateKey(file));
            finish();
        });
    }
    let enqueued = 0;
    async function prepare(from: number, to: number) {
        const next = bytes(to);
        const write = await prepareLocalRevision({
            db, fileId: file, vaultId: vault, current, owner: false,
            bytes: next, opened: await hash(bytes(from)), author: async () => device,
            onEnqueued: () => { enqueued++; }
        });
        if (!write) throw Error('missing local write');
        return () => fileTransaction<void>(db, file, 'readwrite', current, ({ store, finish }) => {
            write(store, () => store.transaction.abort());
            store.put(next, file);
            finish();
        });
    }
    await share(false);
    const saved = await prepare(0, 1);
    await saved();
    const pending = await prepare(1, 2);
    await share(true);
    await pending();
    const rows = await history.list(db, current);
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('edit');
    expect(rows[0].origin?.deviceId).toBe(device.publicKey);
    expect(rows[0].head).toBe(await hash(bytes(1)));
    expect((await history.read(db, await hash(bytes(2)), current)).bytes).toEqual(bytes(2));
    expect(enqueued).toBe(0);
});

test('an interrupted history backfill resumes from the newest verified prefix without losing older bytes', async () => {
    const { db, history, save } = fixture();
    // The local transfer skipped two edits and once used zero as its base.
    await save(0, 3);
    const incoming = await Promise.all([3, 2, 1].map(async value => ({
        ...version(1), head: await hash(bytes(value)), prior: await hash(bytes(value - 1)), kind: 'receive' as const
    })));
    const missing = await history.missing(db, incoming, current);
    expect(missing).toEqual(incoming.map(change => change.prior));
    async function accept(index: number, prior: number, guard = current) {
        await history.include(db, incoming.slice(0, index + 1), current, guard,
            { head: incoming[index].prior, bytes: bytes(prior) });
    }
    await accept(0, 2);
    expect(await history.missing(db, incoming, current)).toEqual(missing.slice(1));
    await expect(accept(1, 9)).rejects.toThrow();
    await expect(accept(1, 1, () => { throw Error('withdrawn'); })).rejects.toThrow();
    expect(await history.list(db, current)).toHaveLength(1);
    await accept(1, 1);
    await accept(2, 0);
    expect(await history.missing(db, incoming, current)).toEqual([]);
    for (const [index, row] of incoming.entries()) {
        expect((await history.read(db, row.prior, current)).bytes).toEqual(bytes(2 - index));
    }
    expect((await history.read(db, incoming[0].head, current)).bytes).toEqual(bytes(3));
});

test('a broken history index reports an error without blocking the next primary save', async () => {
    const { db, history, save } = fixture();
    await fileTransaction<void>(db, file, 'readwrite', current, ({ store, finish }) => {
        store.put({ invalid: true }, ['file-data', file, 'mesh-activity', vault, 'index']);
        finish();
    });
    await save(0, 1);
    expect((await history.read(db, await hash(bytes(1)), current)).bytes).toEqual(bytes(1));
    await expect(history.list(db, current)).rejects.toThrow();
});
