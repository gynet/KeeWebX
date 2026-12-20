import { expect, mock, test } from 'bun:test';
import { CryptoEngine, Credentials, Kdbx } from 'kdbxweb';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { offerId } from '@keewebx/sync/catalog';
import { signMemberEdit, signOfflineGrant } from '@keewebx/sync/offline';
import type { Device, VaultState } from '../store';
import { deviceKey, vaultStateKey } from '../records';
import { modelFixture } from './vault-fixture';
import { transactionFixture } from './transaction-fixture';

const storage = transactionFixture();
const browser = { top: {}, isSecureContext: true, RTCPeerConnection: class {} };
browser.top = browser;
Object.assign(globalThis, { window: browser });
CryptoEngine.setArgon2Impl(argon2);
const session = { state: 'open', epoch: 1, isCurrent: (epoch: number) => session.epoch === epoch };
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => session }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: () => false }));
const { mergeMemberBackup } = await import('../owner-merge');
const { rememberLocalSave } = await import('hooks/local-save');
const { state, saved } = await import('../store');
const { scope, syncGrant } = await import('../enrollment');
const { reviewPlan, vaultHost } = await import('../host');
const { activityStore } = await import('../revisions/activity');
const keys = await generateIdentity();
const me = await identity(keys);
const tablet = await identity(await generateIdentity());
const mini = await identity(await generateIdentity());
const current = () => {};
const devices = ['device-sync-devices', 1];
const title = (db: Kdbx) => db.getDefaultGroup().entries[0].fields;

async function setup() {
    storage.reset();
    const { file, model, info } = modelFixture();
    const credentials = new Credentials(null);
    const db = Kdbx.create(credentials, 'Shared');
    db.createEntry(db.getDefaultGroup()).fields.set('Title', 'Initial');
    const initial = await db.save();
    const base = await hash(initial);
    file.db = await Kdbx.load(initial.slice(0), credentials);
    const vault = await scope(file);
    const root = db.getDefaultGroup().uuid.id;
    const networkId = nonce();
    const member: Device = { key: tablet.publicKey, kind: 'mobile', name: 'Tablet', secret: nonce(),
        networkId, ownerKey: me.publicKey, roster: true, admission: nonce() };
    const node: Device = { ...member, key: mini.publicKey, kind: 'headless', name: 'Mini', secret: nonce(), admission: nonce() };
    const id = await offerId(member, root), sourceId = await offerId(node, root);
    const grant = await signOfflineGrant(me, { networkId, node: node.key, recipient: member.key,
        id, sourceId, roster: nonce() + nonce(), name: 'Shared', head: base });
    const peer = { ...await syncGrant(file, member), grantId: nonce(), head: base, base: initial, confirmed: 100 };
    const record: VaultState = {
        peers: [peer, { ...await syncGrant(file, node), grantId: nonce() }],
        copyGrants: [{ key: member.key, id, sync: true }, { key: node.key, id: sourceId, sync: true }]
    };
    storage.seed(deviceKey(), keys);
    storage.seed(devices, [member, node]);
    storage.seed(vaultStateKey(file.id), record);
    storage.seed(file.id, initial);
    rememberLocalSave(model, file, initial);

    async function ownerEdit(field: string, value: string) {
        title(file.db).set(field, value);
        const bytes = await file.db.save();
        storage.seed(file.id, bytes);
        rememberLocalSave(model, file, bytes);
        file.editSeq++;
    }
    async function branch(value: string | ((database: Kdbx) => void)) {
        if (typeof value === 'string') title(db).set('Title', value);
        else value(db);
        const bytes = await db.save();
        const edit = await signMemberEdit(tablet, grant, base, bytes);
        const deliver = () => mergeMemberBackup(model, file, node, member, sourceId, id, edit, bytes, current);
        return { bytes, edit, deliver };
    }
    const reopen = async () => {
        const bytes = await saved(file.id);
        file.db = await Kdbx.load(bytes.slice(0), credentials);
        rememberLocalSave(model, file, bytes);
    };
    return { file, model, info, vault, base, peer, initial, member, node, record, branch, ownerEdit, reopen };
}

test('successive member edits merge independent owner changes, survive a restart and never claim a live confirmation', async () => {
    const { file, branch, ownerEdit, reopen, base, vault } = await setup();
    const first = await branch('One');
    const second = await branch('Two');
    await ownerEdit('Notes', 'Owner');
    expect(await first.deliver()).toBe('applied');
    await reopen();
    expect(await second.deliver()).toBe('applied');
    const merged = await saved(file.id);
    await reopen();
    expect(title(file.db).get('Title')).toBe('Two');
    expect(title(file.db).get('Notes')).toBe('Owner');
    expect(await first.deliver()).toBe('applied');
    expect(await saved(file.id)).toEqual(merged);
    const { peers } = await state(file.id);
    expect(peers[0]).toMatchObject({ head: base, confirmed: 100 });
    expect(peers[1].confirmed).toBeUndefined();
    expect(await activityStore(file.id, vault).list(storage.db, current)).toHaveLength(2);
});

test('a rolled back write remains retryable and a replay does not replace a subsequent owner edit', async () => {
    const { file, branch, ownerEdit, initial, reopen } = await setup();
    const next = await branch('Saved');
    storage.rollback = true;
    await expect(next.deliver()).rejects.toThrow();
    expect(await saved(file.id)).toEqual(initial);
    expect(await next.deliver()).toBe('applied');
    await ownerEdit('Title', 'Later local change');
    await reopen();
    expect(await next.deliver()).toBe('applied');
    expect(title(file.db).get('Title')).toBe('Later local change');
});

test('a direct merge overtaking the node queue consumes only the incorporated branch', async () => {
    const { model, file, peer, branch, ownerEdit, reopen } = await setup();
    const first = await branch('Direct');
    const unknown = await branch('Not yet seen');
    await ownerEdit('Notes', 'Independent');
    const host = vaultHost(model, file, peer, current);
    const merged = await host.reconcile(await host.read(), first.bytes, true);
    if (!merged) throw Error('missing direct merge');
    expect(merged.head).not.toBe(first.edit.head);
    await host.confirm(merged);
    await ownerEdit('Title', 'Newer');
    const latest = await saved(file.id);
    await reopen();
    expect(await first.deliver()).toBe('applied');
    expect(await unknown.deliver()).toBe('review');
    const pending = (await state(file.id)).peers[0];
    const reviewer = vaultHost(model, file, pending, current, true);
    await reviewer.keepLocal(await reviewer.reviewFirstSync());
    expect(await unknown.deliver()).toBe('applied');
    expect(await saved(file.id)).toEqual(latest);
    expect(title(file.db).get('Title')).toBe('Newer');
});

test('another member can build on the raw Headless version after an owner merge and restart', async () => {
    const { model, file, branch, ownerEdit, reopen, member, node, record, base } = await setup();
    const phone = await identity(await generateIdentity());
    const second: Device = { ...member, name: 'Phone', secret: nonce(), key: phone.publicKey, admission: nonce() };
    const root = file.db.getDefaultGroup().uuid.id;
    const id = await offerId(second, root), sourceId = await offerId(node, root);
    record.peers.push({ ...await syncGrant(file, second), grantId: nonce(), head: base, confirmed: 50 });
    record.copyGrants!.push({ id, key: second.key, sync: true });
    storage.seed(devices, [member, node, second]);
    storage.seed(vaultStateKey(file.id), record);

    const first = await branch('Tablet edit');
    await ownerEdit('Notes', 'Independent');
    expect(await first.deliver()).toBe('applied');
    expect(await hash(await saved(file.id))).not.toBe(first.edit.head);
    await reopen();
    const grant = await signOfflineGrant(me, { networkId: node.networkId!, node: node.key, recipient: second.key,
        id, sourceId, roster: nonce() + nonce(), name: 'Shared', head: first.edit.head });
    const copy = await Kdbx.load(first.bytes.slice(0), new Credentials(null));
    title(copy).set('Title', 'Phone edit');
    const bytes = await copy.save();
    const edit = await signMemberEdit(phone, grant, first.edit.head, bytes);
    expect(await mergeMemberBackup(model, file, node, second, sourceId, id, edit, bytes, current)).toBe('applied');
    await reopen();
    expect(title(file.db).get('Title')).toBe('Phone edit');
    expect(title(file.db).get('Notes')).toBe('Independent');
    expect((await state(file.id)).peers[2]).toMatchObject({ head: base, confirmed: 50 });
});

test('a conflicting second edit keeps both versions for review and a manual resolution survives redelivery', async () => {
    const { model, file, branch, ownerEdit, reopen, base } = await setup();
    const first = await branch('One');
    expect(await first.deliver()).toBe('applied');
    await ownerEdit('Title', 'Local');
    const direct = vaultHost(model, file, (await state(file.id)).peers[0], current);
    const underway = await direct.read();
    const second = await branch('Two');
    expect(await second.deliver()).toBe('review');
    await expect(direct.confirm(underway)).rejects.toThrow('stale branch');
    await reopen();
    expect(await second.deliver()).toBe('review');
    const peer = (await state(file.id)).peers[0];
    await expect(vaultHost(model, file, peer, current).read()).rejects.toThrow('member review required');
    expect(peer.head).toBe(base);
    expect(peer.pending).toEqual(second.bytes);
    expect(peer.conflictBase).toBe(first.edit.head);
    expect(title(file.db).get('Title')).toBe('Local');
    const host = vaultHost(model, file, peer, current, true);
    expect(await host.review()).toMatchObject({ mode: 'merge', conflicts: [{ field: 'Title' }] });
    await expect(host.keepLocal(await hash(await saved(file.id)))).rejects.toThrow('merge available');
    const snapshot = await host.read();
    const plan = await reviewPlan(model, file, peer, snapshot, current, ['local']);
    expect(plan.conflicts.map(c => c.field)).toEqual(['Title']);
    await host.install(snapshot, await plan.apply());
    await reopen();
    expect(await second.deliver()).toBe('applied');
    expect(title(file.db).get('Title')).toBe('Local');
    expect((await state(file.id)).peers[0].pending).toBeUndefined();
    expect((await vaultHost(model, file, peer, current).read()).head).toBe(await hash(await saved(file.id)));
});

test('simultaneous group renames can be reviewed without losing the incoming branch or faking a confirmation', async () => {
    const { file, model, ownerEdit, branch, reopen, base } = await setup();
    file.db.getDefaultGroup().name = 'Local group';
    await ownerEdit('Notes', 'Keep');
    const incoming = await branch(db => { db.getDefaultGroup().name = 'Tablet group'; });
    expect(await incoming.deliver()).toBe('review');
    await reopen();
    const peer = (await state(file.id)).peers[0];
    const reviewer = vaultHost(model, file, peer, current, true);
    const local = await saved(file.id);
    const decision = await reviewer.review();
    expect(decision).toEqual({ mode: 'manual', head: await hash(local) });
    await expect(reviewer.keepLocal(nonce())).rejects.toThrow('stale review');
    storage.rollback = true;
    await expect(reviewer.keepLocal(decision.head)).rejects.toThrow();
    expect(await incoming.deliver()).toBe('review');
    await reviewer.keepLocal(decision.head);
    await reopen();
    expect(await incoming.deliver()).toBe('applied');
    const stored = await state(file.id);
    expect(stored.peers[0].pending).toBeUndefined();
    expect(stored.peers[0]).toMatchObject({ head: base, confirmed: 100 });
    expect(stored.previous).toEqual(incoming.bytes);
    const backup = await Kdbx.load(stored.previous!.slice(0), new Credentials(null));
    expect(backup.getDefaultGroup().name).toBe('Tablet group');
    expect(file.db.getDefaultGroup().name).toBe('Local group');
    expect(await saved(file.id)).toEqual(local);
});

test('a staged branch already incorporated on this device can be acknowledged without rewriting the vault', async () => {
    const { file, model, ownerEdit, branch, reopen } = await setup();
    const incoming = await branch('Phone');
    await ownerEdit('Title', 'Other');
    expect(await incoming.deliver()).toBe('review');
    storage.seed(file.id, incoming.bytes);
    await reopen();
    const peer = (await state(file.id)).peers[0];
    const reviewer = vaultHost(model, file, peer, current, true);
    expect(await reviewer.review()).toEqual({ mode: 'current', head: incoming.edit.head });
    await reviewer.keepLocal(incoming.edit.head);
    expect((await state(file.id)).peers[0].pending).toBeUndefined();
    expect(await incoming.deliver()).toBe('applied');
    expect(await saved(file.id)).toEqual(incoming.bytes);
});

test('a later local edit can eliminate all field choices and still require a verified merge', async () => {
    const { file, model, ownerEdit, branch, reopen } = await setup();
    const incoming = await branch('Tablet');
    await ownerEdit('Title', 'Phone');
    expect(await incoming.deliver()).toBe('review');
    await ownerEdit('Title', 'Initial');
    await ownerEdit('Notes', 'Independent');
    await reopen();
    const peer = (await state(file.id)).peers[0];
    const reviewer = vaultHost(model, file, peer, current, true);
    const local = await reviewer.read();
    expect(await reviewer.review()).toEqual({ mode: 'merge', conflicts: [], head: local.head });
    const plan = await reviewPlan(model, file, peer, local, current);
    await reviewer.install(local, await plan.apply());
    await reopen();
    expect(title(file.db).get('Title')).toBe('Tablet');
    expect(title(file.db).get('Notes')).toBe('Independent');
    expect(await incoming.deliver()).toBe('applied');
});

test('a corrupt review copy cannot be dismissed as a whole-copy decision', async () => {
    const { file, model, ownerEdit, branch } = await setup();
    const incoming = await branch('Other');
    await ownerEdit('Title', 'Phone');
    expect(await incoming.deliver()).toBe('review');
    const stored = await state(file.id);
    const peer = stored.peers[0];
    new Uint8Array(peer.pending!)[0] ^= 1;
    storage.seed(vaultStateKey(file.id), stored);
    const reviewer = vaultHost(model, file, peer, current, true);
    await expect(reviewer.review()).rejects.toThrow('stale review');
    await expect(reviewer.keepLocal(await hash(await saved(file.id)))).rejects.toThrow('stale review');
    expect((await state(file.id)).peers[0].pendingHead).toBe(incoming.edit.head);
});

test('a member contribution requires the original vault and both current grants, including at commit', async () => {
    const { file, info, branch, record, initial, member, node } = await setup();
    const change = await branch('Edited');
    file.dirty = true;
    expect(await change.deliver()).toBe('deferred');
    file.dirty = false;
    Object.assign(info, { shareSource: { owner: nonce(), id: nonce() } });
    expect(await change.deliver()).toBe('deferred');
    Reflect.deleteProperty(info, 'shareSource');
    for (const removed of [member, node]) {
        storage.seed(vaultStateKey(file.id), { ...record, copyGrants: record.copyGrants!.filter(g => g.key !== removed.key) });
        await expect(change.deliver()).rejects.toThrow('inactive vault share');
    }
    storage.seed(vaultStateKey(file.id), record);
    storage.beforeWrite = () => storage.seed(devices, [{ ...member, admission: nonce() }, node]);
    await expect(change.deliver()).rejects.toThrow('stale membership');
    expect(await saved(file.id)).toEqual(initial);
});

test('an invalid member copy or another tab replacing the open vault cannot commit or earn a receipt', async () => {
    const { file, branch, initial } = await setup();
    const tampered = await branch('Edited');
    new Uint8Array(tampered.bytes)[0] ^= 1;
    await expect(tampered.deliver()).rejects.toThrow('member edit snapshot');
    const latest = await branch('Latest');
    storage.seed(file.id, await file.db.save());
    await expect(latest.deliver()).rejects.toThrow('open vault changed');
    storage.seed(file.id, initial);
    expect(await latest.deliver()).toBe('applied');
    expect(title(file.db).get('Title')).toBe('Latest');
});

test('resuming a catalog-only node never bypasses a paused node or an editor waiting for consent', async () => {
    const { file, record, branch } = await setup();
    const [editor, backup] = record.peers;
    const contribution = await branch('After resuming the node');
    editor.awaitingConsent = backup.awaitingConsent = true;
    storage.seed(vaultStateKey(file.id), record);
    await expect(contribution.deliver()).rejects.toThrow('inactive vault share');
    delete editor.awaitingConsent;
    backup.paused = true;
    storage.seed(vaultStateKey(file.id), record);
    await expect(contribution.deliver()).rejects.toThrow('inactive vault share');
    delete backup.paused;
    storage.seed(vaultStateKey(file.id), record);
    expect(await contribution.deliver()).toBe('applied');
});
