import { expect, test } from 'bun:test';
import { hash, nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, type RosterPeer } from '@keewebx/mesh';
import { ownerTag } from '@keewebx/sync/catalog';
import { decodeOffline, encodeOffline, signOfflineGrant, type OfflineGrant } from '@keewebx/sync/offline';
import { signRevision, type RevisionSnapshot } from '@keewebx/sync/revision';
import { me } from '../../../shared/p2p/tests/link';
import { offlineVaults } from '../src/offline-vaults';
import type { HeadlessStore } from '../src/store';

async function fixture() {
    const [owner, node, phone, tablet, otherNode] = await Promise.all([me(), me(), me(), me(), me()]);
    const pin = { ownerKey: owner.publicKey, networkId: nonce(), roster: true } as const;
    const peer: RosterPeer = { ...pin, key: owner.publicKey, secret: nonce() };
    const member = (id: Identity, kind: RosterPeer['kind']): RosterPeer =>
        ({ ...pin, key: id.publicKey, admission: nonce(), kind, secret: nonce() });
    const members = [member(node, 'headless'), member(phone, 'mobile'), member(tablet, 'mobile'), member(otherNode, 'headless')];
    const { roster } = await publishRoster(owner, pin.networkId, 1, members);
    const sourceId = nonce(), id = nonce(), bytes = new Uint8Array([1, 2, 3]).buffer;
    const vaultId = await ownerTag(peer, sourceId);
    const history: RevisionSnapshot[] = [];
    async function append(data = bytes, parents = history.map(item => item.revision.revisionId)) {
        const revision = await signRevision(node, { vaultId, parents, timestamp: Date.now() }, data);
        history.push({ revision, bytes: data });
    }
    const store: HeadlessStore = {
        async list(key) { return key === vaultId ? history.map(item => item.revision) : []; },
        async read(key, revisionId) {
            return history.find(item => item.revision.vaultId === key && item.revision.revisionId === revisionId);
        },
        async putIfAbsent() { throw Error('unexpected write'); },
        close() {}
    };
    let saved: OfflineGrant[] = [];
    const index = { read: () => saved, write: (all: OfflineGrant[]) => { saved = all; } };
    const controller = new AbortController();
    const service = offlineVaults(store, node, index, controller.signal);
    const admit = () => service.admitted(roster, [peer, ...members.slice(1)]);
    function client(identity: Identity) {
        const session = service.session(identity.publicKey, () => true);
        const lists: unknown[] = [], replies: { fields: string[]; bytes?: ArrayBuffer; signal?: AbortSignal }[] = [];
        session.ready(async (fields, bytes, signal) => {
            if (fields[0] === 'list') lists.push(decodeOffline(bytes));
            else replies.push({ fields, bytes, signal });
        });
        return {
            lists, replies, close: session.closed,
            get: (grant: OfflineGrant) => session.message(['get', grant.id, grant.head]),
            access: (grants: OfflineGrant[]) => session.message(['access', sourceId], encodeOffline(grants)),
            retain: (ids: string[]) => session.message(['retain'], encodeOffline([{ sourceId, ids }]))
        };
    }
    const body = {
        sourceId, id, head: await hash(bytes), name: 'Test', networkId: pin.networkId, roster: roster.signature,
        node: node.publicKey, recipient: phone.publicKey
    };
    const grant = await signOfflineGrant(owner, body);
    const sender = client(owner), receiver = client(phone), other = client(tablet);
    return { sender, receiver, other, owner, node, phone, tablet, otherNode, grant, body, store, index, append,
        service, controller, admit, bytes, client };
}

test('the issuer must authorize the exact stored bytes, recipient, node, source and live roster', async () => {
    const { owner, otherNode, sender, receiver, other, index, body, grant, append, admit } = await fixture();
    await admit();
    await sender.access([grant]);
    expect(index.read()).toEqual([]);
    await append();
    await other.access([grant]);
    await sender.access([{ ...grant, name: 'Different' }]);
    for (const changed of [
        { head: nonce() }, { sourceId: nonce() }, { networkId: nonce() }, { roster: nonce() + nonce() },
        { node: otherNode.publicKey }, { recipient: otherNode.publicKey }, { recipient: (await me()).publicKey }
    ]) await sender.access([await signOfflineGrant(owner, { ...body, ...changed })]);
    expect(index.read()).toEqual([]);
    expect(receiver.lists).toEqual([[]]);
    await sender.access([grant]);
    expect(receiver.lists.at(-1)).toEqual([grant]);
    await receiver.get({ ...grant, head: nonce() });
    expect(receiver.replies[0].fields).toEqual(['gone', grant.id]);
    await other.retain([]);
    expect(index.read()).toEqual([grant]);
});

test('replacement and retention narrow the current recipient list without granting anything new', async () => {
    const { owner, tablet, sender, receiver, other, body, grant, append, admit } = await fixture();
    const second = await signOfflineGrant(owner, { ...body, id: nonce(), recipient: tablet.publicKey });
    await append();
    await admit();
    await sender.access([grant, second]);
    expect(receiver.lists.at(-1)).toEqual([grant]);
    expect(other.lists.at(-1)).toEqual([second]);
    await sender.retain([grant.id]);
    await sender.retain([grant.id, second.id]);
    expect(other.lists).toEqual([[], [second], []]);
    await sender.access([second]);
    expect(receiver.lists.at(-1)).toEqual([]);
    await sender.access([]);
    expect(other.lists.at(-1)).toEqual([]);
});

test('an early withdrawal is applied before publishing restored offers, never before admission', async () => {
    const { index, grant, sender, receiver, append, admit } = await fixture();
    await append();
    index.write([grant]);
    await sender.retain([]);
    // Even a newer keep-list must never restore an earlier withdrawal.
    await sender.retain([grant.id]);
    expect(receiver.lists).toEqual([]);
    expect(index.read()).toEqual([grant]);
    await admit();
    expect(receiver.lists).toEqual([[]]);
    expect(index.read()).toEqual([]);
});

test('closing an older session preserves the replacement’s pending withdrawal', async () => {
    const { owner, grant, sender, receiver, index, append, admit, client } = await fixture();
    await append();
    index.write([grant]);
    await sender.retain([grant.id]);
    const replacement = client(owner);
    await replacement.retain([]);
    sender.close();
    await admit();
    expect(sender.lists).toEqual([]);
    expect(replacement.lists).toEqual([[]]);
    expect(receiver.lists).toEqual([[]]);
    expect(index.read()).toEqual([]);
    await replacement.access([grant]);
    expect(receiver.lists).toEqual([[], [grant]]);
});

test.each(['revoke', 'disconnect', 'stop'])('a blocked SQLite read cannot outlive %s', async reason => {
    const { controller, grant, receiver, sender, store, append, admit } = await fixture();
    await append();
    await admit();
    await sender.access([grant]);
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const read = store.read;
    store.read = async (...args) => {
        reading.resolve();
        await release.promise;
        return read(...args);
    };
    const request = receiver.get(grant);
    await reading.promise;
    if (reason === 'revoke') await sender.access([]);
    if (reason === 'disconnect') receiver.close();
    if (reason === 'stop') controller.abort();
    release.resolve();
    await request;
    expect(receiver.replies.map(item => item.fields)).toEqual(reason === 'revoke' ? [['gone', grant.id]] : []);
});

test('revocation cancels queued bytes and a failed index write disables stale reads', async () => {
    const { receiver, grant, sender, index, append, admit, bytes } = await fixture();
    await append();
    await admit();
    await sender.access([grant]);
    await receiver.get(grant);
    const delivery = receiver.replies[0];
    expect(delivery.bytes).toEqual(bytes);
    expect(delivery.signal?.aborted).toBe(false);
    index.write = () => { throw Error('disk full'); };
    await sender.access([]);
    expect(delivery.signal?.aborted).toBe(true);
    expect(receiver.lists.at(-1)).toEqual([]);
    await receiver.get(grant);
    expect(receiver.replies.at(-1)?.fields).toEqual(['gone', grant.id]);
});

test('a changed backup withdraws the old head before storage and cannot inherit its grant', async () => {
    const { service, owner, sender, receiver, grant, bytes, append, admit } = await fixture();
    await append();
    await admit();
    await sender.access([grant]);
    await service.backup(owner.publicKey, grant.sourceId, bytes, async () => {});
    expect(receiver.lists.at(-1)).toEqual([grant]);
    const next = new Uint8Array([4, 5, 6]).buffer;
    await service.backup(owner.publicKey, grant.sourceId, next, async () => {
        expect(receiver.lists.at(-1)).toEqual([]);
        await sender.access([grant]);
        expect(receiver.lists.at(-1)).toEqual([]);
        await append(next);
    });
    await sender.access([grant]);
    expect(receiver.lists.at(-1)).toEqual([]);
    await receiver.get(grant);
    expect(receiver.replies.at(-1)?.fields).toEqual(['gone', grant.id]);
});

test.each(['newer', 'fork', 'corrupt'])('a grant never retrieves an obsolete or damaged snapshot (%s)', async reason => {
    const { sender, receiver, grant, store, append, admit } = await fixture();
    await append();
    await admit();
    await sender.access([grant]);
    const next = new Uint8Array([4, 5, 6]).buffer;
    if (reason === 'corrupt') {
        const read = store.read;
        store.read = async (...args) => ({ ...(await read(...args))!, bytes: next });
    } else await append(next, reason === 'fork' ? [] : undefined);
    await receiver.get(grant);
    expect(receiver.replies.at(-1)?.fields).toEqual(['gone', grant.id]);
});
