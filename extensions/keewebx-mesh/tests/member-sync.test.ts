import { expect, mock, test } from 'bun:test';
import { CryptoEngine, Credentials, Kdbx } from 'kdbxweb';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import { signOfflineGrant } from '@keewebx/sync/offline';
import type { Device, Peer, VaultState } from '../store';
import { deviceKey, vaultStateKey } from '../records';
import { modelFixture } from './vault-fixture';
import { transactionFixture } from './transaction-fixture';

const storage = transactionFixture();
const browser = { top: {}, isSecureContext: true, RTCPeerConnection: class {} };
browser.top = browser;
Object.assign(globalThis, { window: browser });
CryptoEngine.setArgon2Impl(argon2);
const session = { state: 'open', epoch: 1, isCurrent: (epoch: number) => session.epoch === epoch };
let draft = false;
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => session }));
mock.module('app/pending-drafts', () => ({ blocksVaultReplacement: () => draft }));
const { rememberLocalSave } = await import('hooks/local-save');
const { openMemberSync } = await import('../member-sync');
const { state, saved } = await import('../store');
const { syncGrant } = await import('../enrollment');
const { reviewPlan, vaultHost } = await import('../host');
const { activityStore } = await import('../revisions/activity');
const keys = await generateIdentity();
const me = await identity(keys);
const sender = await identity(await generateIdentity());
const mini = await identity(await generateIdentity());
const current = () => {};
const devices = ['device-sync-devices', 1];
const fields = (db: Kdbx) => db.getDefaultGroup().entries[0].fields;
type Snapshot = { bytes: ArrayBuffer; head: string };

async function setup() {
    storage.reset();
    draft = false;
    session.state = 'open';
    const { file, model, info } = modelFixture();
    const credentials = new Credentials(null);
    const original = Kdbx.create(credentials, 'Work');
    original.createEntry(original.getDefaultGroup()).fields.set('Title', 'Initial');
    const initial = await original.save();
    const first = { bytes: initial, head: await hash(initial) };
    const networkId = nonce();
    const owner: Device = { key: sender.publicKey, kind: 'mobile', name: 'Phone', secret: nonce(),
        networkId, ownerKey: me.publicKey, roster: true, admission: nonce() };
    const node: Device = { ...owner, key: mini.publicKey, kind: 'headless', name: 'Mini', secret: nonce(), admission: nonce() };
    const id = await offerId(owner, original.getDefaultGroup().uuid.id);
    const source = { id, owner: await ownerTag(owner, id) };
    Object.assign(info, { shareSource: source });
    const grant = await signOfflineGrant(sender, { networkId, node: node.key, recipient: me.publicKey,
        id, sourceId: nonce(), roster: nonce() + nonce(), name: 'Work', head: first.head }, true);
    const offer = { node, owner, grant };
    storage.seed(deviceKey(), keys);
    storage.seed(devices, [owner, node]);
    storage.seed(file.id, initial);
    async function reopen() {
        const bytes = await saved(file.id);
        file.db = await Kdbx.load(bytes.slice(0), credentials);
        rememberLocalSave(model, file, bytes);
    }
    await reopen();
    const binding = await syncGrant(file, owner);
    // Opening a received copy seeds the baseline before any direct receipt.
    const peer = { ...binding, source, grantId: nonce(), head: first.head, base: initial };
    function authorize(changes: Partial<Peer> = {}) {
        const record: VaultState = { peers: [{ ...peer, ...changes }] };
        storage.seed(vaultStateKey(file.id), record);
    }
    authorize();
    async function edit(base: Snapshot, key: string, value: string) {
        const version = await Kdbx.load(base.bytes.slice(0), credentials);
        fields(version).set(key, value);
        const bytes = await version.save();
        return { head: await hash(bytes), bytes, base: base.head };
    }
    async function install(snapshot: Snapshot) {
        storage.seed(file.id, snapshot.bytes);
        file.editSeq++;
        await reopen();
    }
    const open = () => openMemberSync(model, file, offer, current);
    return { model, file, info, owner, node, peer, offer, first, authorize, edit, reopen, install, open };
}

test('a local receipt survives reopening without advancing the direct editor baseline', async () => {
    const { file, edit, install, first, open, reopen } = await setup();
    const local = await edit(first, 'Title', 'Member edit');
    await install(local);
    const operation = await open();
    expect(operation.base.head).toBe(first.head);
    expect(operation.local.head).toBe(local.head);
    // The network can release or transfer either buffer before the receipt.
    new Uint8Array(operation.local.bytes).fill(0);
    await operation.remember();
    await reopen();
    const resumed = await open();
    expect(resumed.base).toEqual({ head: local.head, bytes: local.bytes });
    expect(resumed.direct).toBe(first.head);
    const stored = await state(file.id);
    expect(stored.peers[0].confirmed).toBeUndefined();
    expect(stored.peers[0].head).toBe(first.head);
    expect(stored.previous).toBeUndefined();
});

test('an untouched copy takes the published bytes and keeps the original owner as its sole editor', async () => {
    const { file, edit, first, open, peer } = await setup();
    const next = await edit(first, 'Title', 'From tablet');
    expect(await (await open()).merge(next)).toBe('applied');
    expect(await saved(file.id)).toEqual(next.bytes);
    expect(fields(file.db).get('Title')).toBe('From tablet');
    expect((await open()).base.head).toBe(next.head);
    const record = await state(file.id);
    expect(record.peers).toEqual([peer]);
    expect(record.previous).toEqual(first.bytes);
    const journal = await activityStore(file.id, peer.scope).list(storage.db, current);
    expect(journal).toHaveLength(1);
    expect(journal[0].kind).toBe('receive');
});

test('independent edits merge against the last node version and leave the merged copy ready to upload', async () => {
    const { file, first, edit, open, install, reopen } = await setup();
    const prior = await edit(first, 'Title', 'One');
    await install(prior);
    await (await open()).remember();
    const mine = await edit(prior, 'Notes', 'Private notes');
    const theirs = await edit(prior, 'Title', 'Two');
    await install(mine);
    expect(await (await open()).merge(theirs)).toBe('applied');
    await reopen();
    const merged = await open();
    expect(fields(file.db).get('Notes')).toBe('Private notes');
    expect(fields(file.db).get('Title')).toBe('Two');
    expect(merged.base.head).toBe(theirs.head);
    expect(merged.local.head).not.toBe(theirs.head);
    expect(merged.direct).toBe(first.head);
    await merged.remember();
    expect((await open()).base.head).toBe(merged.local.head);
});

test('a conflict retains both copies and the exact node ancestor for the existing review dialog', async () => {
    const { model, file, edit, first, open, install, reopen } = await setup();
    const prior = await edit(first, 'Title', 'Node baseline');
    await install(prior);
    await (await open()).remember();
    const mine = await edit(prior, 'Title', 'Mine');
    const theirs = await edit(prior, 'Title', 'Theirs');
    await install(mine);
    expect(await (await open()).merge(theirs)).toBe('review');
    await reopen();
    expect(await saved(file.id)).toEqual(mine.bytes);
    const peer = (await state(file.id)).peers[0];
    expect(peer.head).toBe(first.head);
    expect(peer.pending).toEqual(theirs.bytes);
    expect(peer.conflictBase).toBe(prior.head);
    await expect(open()).rejects.toThrow('inactive member grant');
    const host = vaultHost(model, file, peer, current, true);
    const snapshot = await host.read();
    const plan = await reviewPlan(model, file, peer, snapshot, current, ['local']);
    expect(plan.conflicts.map(c => c.field)).toEqual(['Title']);
    await host.install(snapshot, await plan.apply());
    await reopen();
    expect(fields(file.db).get('Title')).toBe('Mine');
    expect((await open()).base.head).toBe(theirs.head);
});

test('an advanced direct receipt cannot be rolled back by a lagging or unproven owner snapshot', async () => {
    const { file, first, edit, open, install, authorize } = await setup();
    const direct = await edit(first, 'Title', 'Owner revision');
    await install(direct);
    authorize({ head: direct.head, base: direct.bytes, confirmed: 321 });
    const operation = await open();
    expect(operation.base.head).toBe(direct.head);
    expect(await operation.merge(first)).toBe('deferred');
    expect(await saved(file.id)).toEqual(direct.bytes);
    const next = await edit(direct, 'Title', 'Next member');
    expect(await operation.merge(next)).toBe('applied');
    expect(await saved(file.id)).toEqual(next.bytes);
});

test('the node catching up to direct sync preserves newer local changes', async () => {
    const { file, first, edit, open, install, authorize } = await setup();
    await (await open()).remember();
    const direct = await edit(first, 'Title', 'Owner revision');
    const mine = await edit(direct, 'Title', 'Unpublished');
    await install(mine);
    authorize({ head: direct.head, base: direct.bytes, confirmed: 321 });
    const operation = await open();
    expect(operation.base.head).toBe(first.head);
    expect(operation.direct).toBe(direct.head);
    expect(await operation.merge(first)).toBe('deferred');
    const unproven = await edit(first, 'Title', 'Unrelated owner snapshot');
    expect(await operation.merge({ head: unproven.head, bytes: unproven.bytes })).toBe('deferred');
    expect(await operation.merge(direct)).toBe('applied');
    expect(await saved(file.id)).toEqual(mine.bytes);
    expect((await open()).base.head).toBe(direct.head);
});

test('an aborted commit or changed membership cannot advance the checkpoint', async () => {
    const { first, file, owner, node, edit, open } = await setup();
    const next = await edit(first, 'Title', 'Next');
    storage.rollback = true;
    await expect((await open()).merge(next)).rejects.toThrow();
    expect(await saved(file.id)).toEqual(first.bytes);
    const retry = await open();
    expect(retry.base.head).toBe(first.head);
    storage.beforeWrite = () => storage.seed(devices, [owner, { ...node, admission: nonce() }]);
    await expect(retry.merge(next)).rejects.toThrow('stale membership');
    expect(await saved(file.id)).toEqual(first.bytes);
});

test('a stale operation cannot overwrite a checkpoint, a direct grant or the file saved in another tab', async () => {
    const { first, file, edit, open, authorize } = await setup();
    const next = await edit(first, 'Title', 'Next');
    const firstRead = await open(), secondRead = await open();
    await firstRead.remember();
    await expect(secondRead.merge(next)).rejects.toThrow('member checkpoint changed');
    const old = await open();
    authorize({ grantId: nonce() });
    await expect(old.remember()).rejects.toThrow('member grant changed');
    const original = await open();
    storage.seed(file.id, next.bytes);
    await expect(original.remember()).rejects.toThrow('member vault changed on disk');
    await expect(open()).rejects.toThrow('open vault changed');
});

test('a lock, changed credentials, a draft or a different pairing invalidates a pending operation', async () => {
    const { first, file, open, edit, authorize, peer, info } = await setup();
    const other = await edit(first, 'Title', 'Remote edit');
    const operation = await open();
    session.epoch++;
    expect(operation.validate).toThrow();
    await expect(operation.merge(other)).rejects.toThrow();
    const second = await open();
    file.editSeq++;
    expect(second.validate).toThrow();
    const credentialCheck = await open();
    file.db.credentials = new Credentials(null);
    expect(credentialCheck.validate).toThrow();
    const third = await open();
    draft = true;
    await expect(third.remember()).rejects.toThrow();
    draft = false;
    for (const changes of [{ paused: true }, { removed: true }, { awaitingConsent: true }, { secret: nonce() },
        { grantId: undefined }, { scope: nonce() }, { source: { ...peer.source, owner: nonce() } }]) {
        authorize(changes);
        await expect(open()).rejects.toThrow();
    }
    authorize();
    expect((await open()).base.head).toBe(first.head);
    Reflect.deleteProperty(info, 'shareSource');
    await expect(open()).rejects.toThrow();
    expect(await saved(file.id)).toEqual(first.bytes);
});

test('wrong baseline, tampered bytes, and a snapshot of another vault cannot replace the open copy', async () => {
    const { file, first, open, authorize } = await setup();
    authorize({ head: nonce() });
    await expect(open()).rejects.toThrow('invalid editor baseline');
    authorize();
    const operation = await open();
    await expect(operation.merge({ ...first, head: nonce() })).rejects.toThrow('invalid member snapshot');
    const bytes = await Kdbx.create(new Credentials(null), 'Elsewhere').save();
    await expect(operation.merge({ bytes, head: await hash(bytes) })).rejects.toThrow('vault mismatch');
    expect(await saved(file.id)).toEqual(first.bytes);
});

test('snapshot-only authorization and another recipient cannot enable member sync', async () => {
    const { model, file, offer } = await setup();
    const { edits, ...snapshotOnly } = offer.grant;
    await expect(openMemberSync(model, file, { ...offer, grant: snapshotOnly }, current))
        .rejects.toThrow('wrong member offer');
    const { signature, owner, ...body } = snapshotOnly;
    const grant = await signOfflineGrant(sender, { ...body, recipient: (await identity(await generateIdentity())).publicKey }, true);
    await expect(openMemberSync(model, file, { ...offer, grant }, current)).rejects.toThrow('wrong member offer');
});
