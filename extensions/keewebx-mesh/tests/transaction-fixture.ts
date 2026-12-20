import { afterAll, mock } from 'bun:test';

// Only the backing store is simulated. Requests operate on a transaction
// snapshot and an aborted write never reaches the next transaction.
export function transactionFixture() {
    const key = (id: IDBValidKey) => JSON.stringify(id);
    let data = new Map<string, unknown>();
    const fixture = {
        beforeWrite: undefined as (() => void) | undefined,
        rollback: false,
        reset() { data.clear(); fixture.beforeWrite = undefined; fixture.rollback = false; },
        seed(id: IDBValidKey, value: unknown) { data.set(key(id), structuredClone(value)); },
        get(id: IDBValidKey) { return structuredClone(data.get(key(id))); }
    };
    function transaction(_table: string, mode: IDBTransactionMode) {
        if (mode === 'readwrite') {
            fixture.beforeWrite?.();
            fixture.beforeWrite = undefined;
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
                openCursor: (id: IDBValidKey) => request(staged.has(key(id)) ? { key: id, value: staged.get(key(id)) } : null),
                put: (value: unknown, id: IDBValidKey) => staged.set(key(id), structuredClone(value)),
                add(value: unknown, id: IDBValidKey) {
                    if (staged.has(key(id))) throw Error('duplicate key');
                    staged.set(key(id), structuredClone(value));
                },
                delete: (id: IDBValidKey) => staged.delete(key(id))
            })
        });
        queueMicrotask(() => {
            while (!aborted && steps.length) steps.shift()!();
            if (aborted) return;
            if (mode === 'readwrite') {
                if (fixture.rollback) {
                    fixture.rollback = false;
                    return tx.abort();
                }
                data = staged;
            }
            tx.dispatchEvent(new Event('complete'));
            tx.oncomplete();
        });
        return tx;
    }
    const db = { name: 'test', transaction } as unknown as IDBDatabase;
    const io = {
        db, initDb: (done: () => void) => done(),
        beginTransaction: (mode: IDBTransactionMode) => transaction('files', mode)
    };
    mock.module('storage', () => ({ Storage: { cache: { io, enabled: true } } }));
    if (!globalThis.indexedDB) {
        Object.defineProperty(globalThis, 'indexedDB', {
            configurable: true, value: { cmp: (a: IDBValidKey, b: IDBValidKey) => key(a).localeCompare(key(b)) }
        });
        afterAll(() => { Reflect.deleteProperty(globalThis, 'indexedDB'); });
    }
    return Object.assign(fixture, { db });
}
