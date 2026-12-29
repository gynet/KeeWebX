import { afterEach, expect, mock, setSystemTime, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { signMemberEdit, signOfflineGrant, type MemberTip } from '@keewebx/sync/offline';
import type { FileModel } from 'models/file-model';
import type { AppModel } from 'models/app-model';
import type { OfflineVaults, MemberReceipt } from '../offline-vaults';

const signer = () => generateIdentity().then(identity);
const [owner, writer, node, reader] = await Promise.all([signer(), signer(), signer(), signer()]);
const networkId = nonce(), roster = { signature: nonce() + nonce() };
const device = (key: string) => ({ key, secret: nonce(), networkId });
const source = device(owner.publicKey), server = { ...device(node.publicKey), kind: 'headless' };
const author = device(writer.publicKey), browser = device(reader.publicKey);
const original = Uint8Array.of(1).buffer, mine = Uint8Array.of(2).buffer, theirs = Uint8Array.of(3).buffer;
const head = await hash(original), saved = await hash(mine), sourceId = nonce(), id = nonce();
const shared = { node: node.publicKey, roster: roster.signature, head, networkId, sourceId, name: 'Family' };
const grant = await signOfflineGrant(owner, { ...shared, id, recipient: browser.key }, true);
const other = await signOfflineGrant(owner, { ...shared, id: nonce(), recipient: author.key }, true);
const branch = await signMemberEdit(writer, other, head, theirs);
const merged = nonce();
const open = mock(), permissions = mock(), consume = mock(), state = mock();
mock.module('../member-sync', () => ({ openMemberSync: open }));
mock.module('../owner-merge', () => ({ mergeMemberBackup: consume }));
mock.module('../store', () => ({ offlinePermissions: permissions, state }));
mock.module('hooks/local-save', () => ({ openedLocalHash: async () => merged }));
const { MemberBackups } = await import('../member-backups');
afterEach(() => { setSystemTime(); });

function fixture(originalDevice = false) {
    const info = originalDevice ? {} : { shareSource: { id } };
    const model = { fileInfos: { get: () => info } } as unknown as AppModel;
    const file = { id: nonce(), editSeq: 1, db: {} } as FileModel;
    const access = { members: [author, source, server, browser], roster, node: server,
        shares: [{ fileId: file.id, sourceId, recipients: [{ key: author.key, id: other.id }] }] };
    permissions.mockReset().mockResolvedValue(access);
    state.mockReset().mockResolvedValue({ peers: [] });
    const local = { local: { head: saved, bytes: mine }, base: { head, bytes: original }, direct: head,
        checkpointed: false, installedHead: undefined as string | undefined,
        validate: mock(), remember: mock(), merge: mock().mockResolvedValue('applied') };
    open.mockReset().mockResolvedValue(local);
    consume.mockReset().mockResolvedValue('applied');
    const channel = { ready: true, tip: mock().mockResolvedValue({ grant }), read: mock().mockResolvedValue(theirs),
        put: mock(), get: mock().mockResolvedValue(theirs), poll: mock().mockResolvedValue([{ ...branch, id: other.id }]),
        ack: mock() };
    const link = { node: server, me: originalDevice ? owner : reader, channel, receipts: new Map<string, MemberReceipt>() };
    const route = originalDevice ? { link, source: sourceId } : { link, offer: { node: server, owner: source, grant } };
    const vaults = { memberLinks: () => [route], listed: () => true };
    const changed = mock(), notify = mock();
    const jobs = new MemberBackups(model, vaults as unknown as OfflineVaults, notify, changed);
    const tick = () => jobs.tick(file, () => true);
    const status = () => link.receipts.get(id)?.status;
    return { channel, changed, jobs, tick, file, access, status, local, receipts: link.receipts };
}

async function until(condition: () => boolean) {
    for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(2);
    expect(condition()).toBe(true);
}

test('the first matching node snapshot is checkpointed once without a direct editor session', async () => {
    const { tick, file, channel, local } = fixture();
    local.local = local.base;
    tick();
    await until(() => local.remember.mock.calls.length === 1);
    local.checkpointed = true;
    file.db = {} as FileModel['db'];
    tick();
    await until(() => open.mock.calls.length === 2);
    expect(local.remember).toHaveBeenCalledTimes(1);
    expect(channel.put).not.toHaveBeenCalled();
});

test('only an exact member copy confirms immediately, and a lost receipt requires fresh validation', async () => {
    const { tick, channel, changed, local, receipts } = fixture();
    channel.tip.mockResolvedValue({ grant, author: other, edit: branch });
    local.installedHead = saved;
    tick();
    await until(() => changed.mock.calls.length === 1);
    expect(receipts.has(id)).toBe(false);
    local.installedHead = branch.head;
    setSystemTime(Date.now() + 16_000);
    tick();
    await until(() => changed.mock.calls.length === 2);
    expect(receipts.get(id)).toEqual({ head: branch.head, status: 'stored' });
    receipts.clear();
    local.local = { head: branch.head, bytes: theirs };
    local.checkpointed = true;
    setSystemTime(Date.now() + 16_000);
    tick();
    await until(() => receipts.has(id));
    expect(open).toHaveBeenCalledTimes(3);
    expect(channel.put).not.toHaveBeenCalled();
    expect(receipts.get(id)).toEqual({ head: branch.head, status: 'stored' });
});

test('a durable receipt alone cannot advance a checkpoint after a competing write', async () => {
    const { channel, local, tick, status, changed } = fixture();
    const competing: MemberTip = { grant, author: other, edit: branch };
    channel.tip.mockResolvedValueOnce({ grant }).mockResolvedValue(competing);
    tick();
    await until(() => status() === 'stored' && channel.tip.mock.calls.length === 2);
    expect(local.remember).not.toHaveBeenCalled();
    setSystemTime(Date.now() + 2000);
    tick();
    await until(() => changed.mock.calls.length === 1);
    expect(local.merge).toHaveBeenCalledWith({ head: branch.head, base: head, bytes: theirs });
    expect(channel.put).toHaveBeenCalledTimes(1);
});

test('closing the vault while sending cancels the upload and discards delayed success', async () => {
    const { jobs, tick, file, channel, status, local } = fixture();
    const pending = Promise.withResolvers<void>();
    channel.put.mockReturnValue(pending.promise);
    tick();
    await until(() => status() === 'sending');
    tick();
    expect(channel.put).toHaveBeenCalledTimes(1);
    const signal: AbortSignal = channel.put.mock.calls[0][3];
    jobs.detach(file);
    expect(signal.aborted).toBe(true);
    pending.resolve();
    await Bun.sleep(2);
    expect(status()).toBeUndefined();
    expect(local.remember).not.toHaveBeenCalled();
});

test('a failed backup retries the exact version after backoff without blocking the vault', async () => {
    const { tick, channel, status } = fixture();
    channel.put.mockRejectedValueOnce(new Error('unavailable'));
    tick();
    await until(() => status() === 'failed');
    tick();
    expect(channel.put).toHaveBeenCalledTimes(1);
    setSystemTime(Date.now() + 4100);
    tick();
    await until(() => status() === 'stored');
    expect(channel.put).toHaveBeenCalledTimes(2);
    expect(channel.put.mock.calls[1][1].head).toBe(saved);
});

test('neither a revoked grant nor a snapshot-only node can receive changes', async () => {
    for (const legacy of [true, false]) {
        const { tick, channel, access, status } = fixture();
        if (legacy) channel.tip.mockResolvedValue(undefined);
        else access.members = [server, browser];
        tick();
        await Bun.sleep(3);
        expect(channel.put).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
        expect(status()).toBeUndefined();
    }
});

test('an untouched editor copy cannot roll back a lagging node', async () => {
    const { tick, channel, local } = fixture();
    local.direct = saved;
    tick();
    await until(() => open.mock.calls.length > 0);
    expect(channel.put).not.toHaveBeenCalled();
    expect(local.merge).not.toHaveBeenCalled();
});

test('the original device skips a pending review without downloading or acknowledging it', async () => {
    const { tick, channel } = fixture(true);
    state.mockResolvedValue({ peers: [{ key: author.key, pendingHead: branch.head }] });
    tick();
    await until(() => state.mock.calls.length > 0);
    expect(channel.get).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
});

test('the issuer acknowledges only applied items and pins its post-merge version', async () => {
    for (const result of ['review', 'deferred', 'applied']) {
        const { tick, channel, changed } = fixture(true);
        consume.mockResolvedValue(result);
        tick();
        await until(() => consume.mock.calls.length === 1);
        if (result === 'applied') {
            expect(channel.ack).toHaveBeenCalledWith(sourceId, other.id, branch.head, expect.any(AbortSignal), merged);
        } else expect(channel.ack).not.toHaveBeenCalled();
        expect(changed.mock.calls.length).toBe(result === 'deferred' ? 0 : 1);
    }
});

test('re-poll after each commit to drain a second edit before a dependent edit by another author', async () => {
    const { tick, channel, access } = fixture(true);
    access.shares[0].recipients.push({ key: browser.key, id });
    const first = { ...branch, id: other.id }, second = { ...first, base: first.head, head: nonce() };
    const dependent = { ...first, id, base: second.head, head: nonce() };
    channel.poll.mockResolvedValueOnce([first, dependent]).mockResolvedValueOnce([second, dependent])
        .mockResolvedValueOnce([dependent]);
    for (let i = 1; i <= 3; i++) {
        tick();
        await until(() => channel.ack.mock.calls.length >= i);
        expect(channel.get).toHaveBeenCalledTimes(i);
        setSystemTime(Date.now() + 1100);
    }
    expect(channel.get.mock.calls.map(args => args[2])).toEqual([first.head, second.head, dependent.head]);
});
