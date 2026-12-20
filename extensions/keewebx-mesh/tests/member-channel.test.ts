import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { catalogTransferTimeoutMs, type OfflineSend } from '@keewebx/sync/catalog';
import { encodeOffline, signMemberEdit, signOfflineGrant } from '@keewebx/sync/offline';
import { MemberChannel } from '../member-channel';

const bytes = Uint8Array.of(1, 2, 3).buffer;
const id = nonce(), source = nonce(), head = await hash(bytes), other = nonce();
const edit = { base: nonce(), head, signature: nonce() + nonce() };
const item = { ...edit, id };
const ready = ['member-ready'];
const stored = ['member-stored', id, head];
const data = ['member-data', source, id, head];
const list = ['member-list', source];
const tip = ['member-tip', id];
const copy = ['member-copy', id, head];

async function signedTip() {
    const signer = () => generateIdentity().then(identity);
    const [owner, node, author, browser] = await Promise.all([signer(), signer(), signer(), signer()]);
    const original = { networkId: nonce(), roster: nonce() + nonce(), node: node.publicKey,
        sourceId: source, name: 'Shared', head: edit.base };
    const grant = await signOfflineGrant(owner, { ...original, id, recipient: browser.publicKey }, true);
    const access = await signOfflineGrant(owner, { ...original, id: other, recipient: author.publicKey }, true);
    return { grant, author: access, edit: await signMemberEdit(author, access, original.head, bytes) };
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => {
    const timers = jest.getTimerCount();
    jest.useRealTimers();
    expect(timers).toBe(0);
});

function fixture(send: OfflineSend = async () => {}, available = true) {
    let active = true;
    const dispatch = mock(send);
    const notify = mock(() => {});
    const channel = new MemberChannel(dispatch, () => active, notify);
    if (available) { channel.start(); channel.receive(ready); }
    const controller = new AbortController();
    return { channel, dispatch, notify, controller, signal: controller.signal, retire() { active = false; } };
}

test('one opt-in handshake per catalog, with no retries or edit traffic for a legacy node', async () => {
    const { channel, dispatch, notify, signal } = fixture(undefined, false);
    channel.receive(ready);
    channel.start();
    channel.start();
    channel.receive([...ready, id]);
    channel.receive(ready, bytes);
    expect(channel.ready).toBe(false);
    await expect(channel.put(id, edit, bytes, signal)).rejects.toThrow();
    await expect(channel.poll(source, signal)).rejects.toThrow();
    await expect(channel.get(source, id, head, signal)).rejects.toThrow();
    await expect(channel.ack(source, id, head, signal)).rejects.toThrow();
    await expect(channel.tip(id, signal)).rejects.toThrow();
    await expect(channel.read(id, head, signal)).rejects.toThrow();
    jest.advanceTimersByTime(catalogTransferTimeoutMs * 2);
    expect(dispatch.mock.calls.map(([fields]) => fields)).toEqual([['member-hello']]);
    expect(notify).not.toHaveBeenCalled();
    channel.receive(ready);
    channel.receive(ready);
    expect(channel.ready).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    channel.close();
    channel.close();
    channel.start();
    channel.receive(ready);
    expect(channel.ready).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(2);
});

test('a receipt can pin the exact merged version before the owner publishes it', async () => {
    const { channel, dispatch, signal } = fixture();
    await channel.ack(source, id, head, signal, other);
    expect(dispatch.mock.calls[1][0]).toEqual(['member-ack', source, id, head, other]);
    await expect(channel.ack(source, id, head, signal, '')).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(2);
});

test('a recipient can verify an owner tip and a signed edit, then request that exact copy', async () => {
    const { channel, dispatch, signal } = fixture();
    const signed = await signedTip();
    for (const value of [{ grant: signed.grant }, signed]) {
        const result = channel.tip(id, signal);
        channel.receive(['member-tip', other], encodeOffline({}));
        channel.receive(tip, encodeOffline(value));
        expect(await result).toEqual(value);
    }
    const pending = channel.read(id, signed.edit.head, signal);
    channel.receive(['member-copy', id, other], new ArrayBuffer(0));
    channel.receive(['member-copy', other, head], new ArrayBuffer(0));
    channel.receive(copy, bytes);
    expect(await pending).toEqual(bytes);
    expect(dispatch.mock.calls.slice(1).map(([fields]) => fields)).toEqual([tip, tip, ['member-read', id, head]]);
});

test('invalid and mismatched offers cannot be accepted as tips', async () => {
    const { channel, signal } = fixture();
    const signed = await signedTip();
    const { edits: _permission, ...snapshotOnly } = signed.grant;
    for (const payload of [undefined, bytes, encodeOffline({ grant: signed.author }),
        encodeOffline({ grant: snapshotOnly }), encodeOffline({ ...signed, grant: snapshotOnly }),
        encodeOffline({ grant: { ...signed.grant, head } }),
        encodeOffline({ ...signed, edit: { ...signed.edit, signature: nonce() + nonce() } })]) {
        const pending = channel.tip(id, signal);
        channel.receive(tip, payload);
        await expect(pending).rejects.toThrow();
    }
    const gone = channel.tip(id, signal);
    channel.receive(['member-gone', id], bytes);
    await expect(gone).rejects.toThrow();
    for (const payload of [undefined, new ArrayBuffer(0)]) {
        const read = channel.read(id, head, signal);
        channel.receive(copy, payload);
        await expect(read).rejects.toThrow();
    }
});

test('member-gone distinguishes an absent tip from failed reads and owner downloads', async () => {
    const { channel, signal } = fixture();
    const result = channel.tip(id, signal);
    const read = channel.read(id, head, signal);
    const get = channel.get(source, id, head, signal);
    const put = channel.put(id, edit, bytes, signal);
    channel.receive(['member-gone', id]);
    expect(await result).toBeUndefined();
    channel.receive(['member-gone', id, head]);
    await expect(read).rejects.toThrow();
    channel.receive(['member-gone', source, id, head]);
    await expect(get).rejects.toThrow();
    channel.receive(stored);
    await put;
});

test.each(['abort', 'close'])('%s after a tip arrives prevents publication after verification', async reason => {
    const { channel, controller, signal } = fixture();
    const signed = await signedTip();
    const result = channel.tip(id, signal);
    channel.receive(tip, encodeOffline(signed));
    if (reason === 'close') channel.close();
    else controller.abort();
    await expect(result).rejects.toThrow();
});

test('put, poll and get correlate the complete response tuple even when replies arrive in reverse order', async () => {
    const { channel, dispatch, signal } = fixture();
    const put = channel.put(id, edit, bytes, signal);
    const poll = channel.poll(source, signal);
    const get = channel.get(source, id, head, signal);
    const second = channel.get(other, id, head, signal);
    await expect(channel.put(id, edit, bytes, signal)).rejects.toThrow();
    await expect(channel.poll(source, signal)).rejects.toThrow();
    await expect(channel.get(source, id, head, signal)).rejects.toThrow();
    channel.receive(['member-failed', id, other]);
    channel.receive(['member-stored', other, head]);
    channel.receive(['member-list', other], encodeOffline([]));
    channel.receive(['member-gone', source, other, head]);
    channel.receive([...data, other], bytes);
    channel.receive(['member-gone', source, id, other]);
    channel.receive(['member-data', other, id, head], Uint8Array.of(4).buffer);
    channel.receive(data, bytes);
    channel.receive(['member-gone', source, id, head]);
    channel.receive(list, encodeOffline([item]));
    channel.receive(stored);
    channel.receive(['member-failed', id, head]);
    expect(await second).toEqual(Uint8Array.of(4).buffer);
    expect(await get).toEqual(bytes);
    expect(await poll).toEqual([item]);
    await put;
    await channel.ack(source, id, head, signal);
    expect(dispatch.mock.calls.slice(1).map(([fields, payload]) => [fields, payload])).toEqual([
        [['member-put', id, edit.base, head, edit.signature], bytes],
        [['member-poll', source], undefined],
        [['member-get', source, id, head], undefined],
        [['member-get', other, id, head], undefined],
        [['member-ack', source, id, head], undefined]
    ]);
});

test('only matching, correctly shaped receipts and data succeed', async () => {
    const { channel, signal } = fixture();
    for (const [fields, payload] of [[['member-failed', id, head], undefined], [stored, bytes]] as const) {
        const put = channel.put(id, edit, bytes, signal);
        channel.receive([...fields], payload);
        await expect(put).rejects.toThrow();
    }
    for (const [fields, payload] of [[['member-gone', source, id, head], bytes], [data, undefined],
        [data, new ArrayBuffer(0)]] as const) {
        const get = channel.get(source, id, head, signal);
        channel.receive([...fields], payload);
        await expect(get).rejects.toThrow();
    }
    const retry = channel.put(id, edit, bytes, signal);
    channel.receive(stored);
    await retry;
});

test('poll validates every entry, refuses duplicate identifiers and bounds lists at 64', async () => {
    const { channel, signal } = fixture();
    const valid = Array.from({ length: 64 }, () => ({ ...edit, id: nonce() }));
    for (const invalid of [null, {}, [null], [item, { ...item, head: other }], [item, ...valid],
        [{ ...item, id: '?' }], [{ ...item, extra: 'unexpected' }], [{ ...item, base: head }],
        [{ ...item, head: 42 }], [{ ...item, signature: 'short' }]]) {
        const poll = channel.poll(source, signal);
        channel.receive(list, encodeOffline(invalid));
        await expect(poll).rejects.toThrow();
    }
    for (const items of [[], valid]) {
        const poll = channel.poll(source, signal);
        channel.receive(list, encodeOffline(items));
        expect(await poll).toEqual(items);
    }
});

test('invalid outgoing fields and pre-canceled operations never reach the queue', async () => {
    const { channel, dispatch, signal, controller } = fixture();
    await expect(channel.put(id, { ...edit, base: '' }, bytes, signal)).rejects.toThrow();
    await expect(channel.put(id, edit, new ArrayBuffer(0), signal)).rejects.toThrow();
    await expect(channel.poll('', signal)).rejects.toThrow();
    await expect(channel.get(source, 'bad', head, signal)).rejects.toThrow();
    await expect(channel.ack(source, id, '', signal)).rejects.toThrow();
    await expect(channel.tip('bad', signal)).rejects.toThrow();
    await expect(channel.read(id, 'bad', signal)).rejects.toThrow();
    controller.abort();
    await expect(channel.poll(source, signal)).rejects.toThrow();
    expect(dispatch).toHaveBeenCalledTimes(1);
});

test.each(['abort', 'close', 'timeout', 'inactive'])('%s releases queued sends and ignores late replies', async reason => {
    const delayed = Promise.withResolvers<void>();
    const { channel, dispatch, signal, controller, retire } = fixture(async ([kind]) => {
        if (kind !== 'member-hello') await delayed.promise;
    });
    const results = Promise.allSettled([channel.put(id, edit, bytes, signal), channel.poll(source, signal),
        channel.get(source, id, head, signal), channel.ack(source, id, head, signal),
        channel.tip(id, signal), channel.read(id, head, signal)]);
    if (reason === 'abort') controller.abort();
    if (reason === 'close') channel.close();
    if (reason === 'timeout') jest.advanceTimersByTime(catalogTransferTimeoutMs);
    if (reason === 'inactive') retire();
    channel.receive(stored);
    channel.receive(list, encodeOffline([item]));
    channel.receive(data, bytes);
    expect(dispatch.mock.calls.slice(1).every(([, , sending]) => sending?.aborted)).toBe(true);
    delayed.resolve();
    expect((await results).every(result => result.status === 'rejected')).toBe(true);
});

test('a reply delivered before the overdue timer on wake cannot acknowledge an expired upload', async () => {
    const { channel, signal } = fixture();
    const put = channel.put(id, edit, bytes, signal);
    setSystemTime(Date.now() + catalogTransferTimeoutMs);
    channel.receive(stored);
    await expect(put).rejects.toThrow();
});

test('a delayed failure of a canceled send cannot reject the retry, and a failed ack can be retried', async () => {
    const delayed = Promise.withResolvers<void>();
    let uploads = 0, acknowledgements = 0;
    const { channel, signal, controller } = fixture(async ([kind]) => {
        if (kind === 'member-put' && !uploads++) await delayed.promise;
        if (kind === 'member-ack' && !acknowledgements++) throw Error('offline');
    });
    const canceled = channel.put(id, edit, bytes, signal);
    controller.abort();
    await expect(canceled).rejects.toThrow();
    const next = new AbortController().signal;
    const retry = channel.put(id, edit, bytes, next);
    delayed.reject(Error('late failure'));
    await expect(channel.ack(source, id, head, next)).rejects.toThrow();
    channel.receive(stored);
    await retry;
    await channel.ack(source, id, head, next);
});
