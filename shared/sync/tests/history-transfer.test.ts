import { expect, test } from 'bun:test';
import { hash, nonce } from '@keewebx/crypto';
import type { Session } from '@keewebx/p2p/session';
import { maxBytes } from '@keewebx/p2p/transport';
import { historyTransfer, type HistoryPort } from '../src/history-transfer';

const manifest = Uint8Array.of(10).buffer;
const authorize = async () => {};

function endpoint(port: Partial<HistoryPort>, write?: (fields: string[], bytes?: ArrayBuffer) => void) {
    const sent: string[][] = [];
    const send: Session['send'] = async (fields, bytes, beforeDispatch, signal) => {
        await beforeDispatch?.();
        if (signal?.aborted) return;
        sent.push(fields);
        write?.(fields, bytes);
    };
    const messages = historyTransfer({
        async offer() { return { manifest, authorize }; },
        async provide() { return undefined; },
        async missing() { return []; },
        async accept() { throw Error('unexpected history entry'); },
        ...port
    }, () => {}, send);
    return { ...messages, sent };
}

test('a live transfer stops at 50 distinct prior versions and persists each before requesting the next', async () => {
    const data = new Map<string, ArrayBuffer>();
    for (let i = 0; i < 51; i++) {
        const bytes = Uint8Array.of(i).buffer;
        data.set(await hash(bytes), bytes);
    }
    const heads = [...data.keys()];
    const requested: string[] = [], accepted: string[] = [];
    const stored = Promise.withResolvers<void>();
    let overlap = false;
    const owner = endpoint({
        async provide(head) {
            if (requested.length !== accepted.length) overlap = true;
            requested.push(head);
            return { bytes: data.get(head)!, authorize };
        }
    }, (fields, bytes) => member.receive(fields, bytes));
    const member = endpoint({
        async missing() { return heads; },
        async accept(head) {
            await Promise.resolve();
            accepted.push(head);
            if (accepted.length === 50) stored.resolve();
        }
    }, (fields, bytes) => owner.receive(fields, bytes));
    owner.offer();
    await stored.promise;
    await Bun.sleep(0);
    expect(accepted).toEqual(heads.slice(0, 50));
    expect(requested).toEqual(accepted);
    expect(overlap).toBe(false);
    member.receive(['history-offer', nonce()], manifest);
    owner.receive(['history-request', owner.sent[0][1], heads[50]]);
    await Bun.sleep(0);
    expect(member.sent).toHaveLength(50);
    expect(requested).toHaveLength(50);
});

test('the receiver rejects stale, unsolicited and mismatched snapshots before storage', async () => {
    const requested = Uint8Array.of(1).buffer, head = await hash(requested);
    const saved: string[] = [];
    let inspected = 0;
    const member = endpoint({
        async missing() { inspected++; return [head, head]; },
        async accept(id) { saved.push(id); }
    });
    const stale = nonce(), id = nonce();
    member.receive(['history-offer', id], new ArrayBuffer(65537));
    member.receive(['history-offer', id, 'extra'], manifest);
    member.receive(['history-offer', 'malformed'], manifest);
    member.receive(['history-entry', id, head], requested);
    expect(inspected).toBe(0);
    member.receive(['history-offer', stale], manifest);
    member.receive(['history-offer', id], manifest);
    member.receive(['history-offer', id], manifest);
    await Bun.sleep(0);
    expect(inspected).toBe(2);
    expect(member.sent).toEqual([['history-request', id, head]]);
    member.receive(['history-entry', stale, head], requested);
    member.receive(['history-entry', id, nonce()], requested);
    member.receive(['history-entry', id, head], Uint8Array.of(2).buffer);
    member.receive(['history-entry', id, head], requested);
    await Bun.sleep(0);
    expect(saved).toEqual([]);
    expect(member.sent).toHaveLength(1);
});

test('the sender does not serve stale batches, parallel or duplicate requests, or unavailable heads', async () => {
    const bytes = Uint8Array.of(1).buffer, head = await hash(bytes);
    const requested: string[] = [], unavailable = nonce();
    const ready = Promise.withResolvers<void>();
    const owner = endpoint({
        async provide(id) {
            requested.push(id);
            return id === head ? { bytes, authorize } : undefined;
        }
    }, fields => { if (fields[0] === 'history-entry') ready.resolve(); });
    owner.receive(['history-request', nonce(), head]);
    owner.offer();
    await Bun.sleep(0);
    owner.offer();
    await Bun.sleep(0);
    const [[, stale], [, id]] = owner.sent;
    owner.receive(['history-request', stale, head]);
    owner.receive(['history-request', id, 'invalid']);
    owner.receive(['history-request', id, head], bytes);
    owner.receive(['history-request', id, head]);
    owner.receive(['history-request', id, unavailable]);
    await ready.promise;
    owner.receive(['history-request', id, head]);
    owner.receive(['history-request', id, unavailable]);
    await Bun.sleep(0);
    expect(requested).toEqual([head, unavailable]);
    expect(owner.sent.slice(2)).toEqual([['history-entry', id, head]]);
});

test('late authorization denial, changed data and oversized offers disclose no history payload', async () => {
    const head = await hash(manifest);
    for (const failure of ['revoked', 'changed', 'large', 'read-error']) {
        const owner = endpoint({
            async offer() { return { manifest: failure === 'large' ? new ArrayBuffer(65537) : manifest, authorize }; },
            async provide() {
                if (failure === 'read-error') throw Error('removed');
                return {
                    bytes: failure === 'changed' ? Uint8Array.of(8).buffer : manifest,
                    async authorize() { if (failure === 'revoked') throw Error('disabled'); }
                };
            }
        });
        owner.offer();
        await Bun.sleep(0);
        if (failure === 'large') {
            expect(owner.sent).toHaveLength(0);
            continue;
        }
        owner.receive(['history-request', owner.sent[0][1], head]);
        await Bun.sleep(0);
        expect(owner.sent).toHaveLength(1);
    }
});

test('a 64 MiB payload budget fits two 32 MiB versions plus a separate manifest, then stops', async () => {
    const bytes = new ArrayBuffer(maxBytes);
    const first = await hash(bytes);
    new Uint8Array(bytes)[0] = 1;
    const second = await hash(bytes), extra = nonce();
    const stored = Promise.withResolvers<void>();
    const requested: string[] = [], accepted: string[] = [];
    const owner = endpoint({
        async provide(head) {
            requested.push(head);
            new Uint8Array(bytes)[0] = head === first ? 0 : 1;
            return { bytes, authorize };
        }
    }, (fields, payload) => member.receive(fields, payload));
    const member = endpoint({
        async missing() { return [first, second, extra]; },
        async accept(head) {
            accepted.push(head);
            if (accepted.length === 2) stored.resolve();
        }
    }, (fields, payload) => owner.receive(fields, payload));
    owner.offer();
    await stored.promise;
    await Bun.sleep(0);
    expect(member.sent).toHaveLength(2);
    expect(accepted).toEqual([first, second]);
    owner.receive(['history-request', owner.sent[0][1], extra]);
    await Bun.sleep(0);
    expect(requested).toEqual([first, second]);
});

test('changing the offer revokes pending reads and cancels a queued authorization before dispatch', async () => {
    const bytes = Uint8Array.of(7).buffer, head = await hash(bytes);
    for (const stage of ['read', 'authorize']) {
        const blocked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        let enabled = true;
        async function wait(at: string) {
            if (stage !== at) return;
            blocked.resolve();
            await release.promise;
        }
        const owner = endpoint({
            async offer() { return enabled ? { manifest, authorize } : undefined; },
            async provide() {
                await wait('read');
                return { bytes, authorize: () => wait('authorize') };
            }
        });
        owner.offer();
        await Bun.sleep(0);
        owner.receive(['history-request', owner.sent[0][1], head]);
        await blocked.promise;
        enabled = false;
        owner.offer();
        release.resolve();
        await Bun.sleep(0);
        expect(owner.sent).toHaveLength(1);
    }
});

test('a new round invalidates lookups and never requests another head after a late write', async () => {
    const head = await hash(manifest);
    for (const stage of ['lookup', 'storage']) {
        const blocked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        async function wait(at: string) {
            if (stage !== at) return;
            blocked.resolve();
            await release.promise;
        }
        const member = endpoint({
            async missing() { await wait('lookup'); return [head, nonce()]; },
            async accept() { await wait('storage'); }
        });
        const id = nonce();
        member.receive(['history-offer', id], manifest);
        if (stage === 'storage') {
            await Bun.sleep(0);
            member.receive(['history-entry', id, head], manifest);
        }
        await blocked.promise;
        member.cancel();
        release.resolve();
        member.receive(['history-offer', nonce()], manifest);
        await Bun.sleep(0);
        expect(member.sent).toHaveLength(stage === 'storage' ? 1 : 0);
    }
});
