import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash, nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, type RosterPeer } from '@keewebx/mesh';
import {
    decodeOffline, encodeOffline, signMemberEdit, signOfflineGrant, verifyMemberEdit, type MemberEdit, type OfflineGrant
} from '@keewebx/sync/offline';
import { MemberChannel } from '../../../extensions/keewebx-mesh/member-channel';
import { me } from '../../../shared/p2p/tests/link';
import { saveCatalogCopy } from '../src/catalog-backup';
import { offlineIndex } from '../src/offline-index';
import { offlineVaults } from '../src/offline-vaults';
import { checkStore, initStore, openStore } from '../src/store';
import { kdbx } from './volume-kdbx.mjs';

function snapshotOnly({ edits: _edits, ...snapshot }: OfflineGrant): OfflineGrant {
    return snapshot;
}

// Only the transport is in memory. Both ends exchange the actual wire fields,
// and restarting Headless discards every session and in-memory authorization.
async function connect(service: ReturnType<typeof offlineVaults>, browser: Identity, stop: AbortSignal) {
    const session = new AbortController();
    const signal = AbortSignal.any([session.signal, stop]);
    const active = () => !signal.aborted;
    const remote = service.session(browser.publicKey, active);
    const opened = Promise.withResolvers<void>();
    const channel = new MemberChannel(async (fields, bytes, sending) => {
        sending?.throwIfAborted();
        await remote.message([...fields], bytes?.slice(0));
    }, active, () => { if (channel.ready) opened.resolve(); });
    let listed: unknown;
    const replies: { fields: string[]; bytes?: ArrayBuffer }[] = [];
    remote.ready(async (fields, bytes, sending) => {
        sending?.throwIfAborted();
        if (fields[0] === 'list') listed = decodeOffline(bytes);
        else if (fields[0].startsWith('member-')) channel.receive([...fields], bytes?.slice(0));
        else replies.push({ fields, bytes });
    });
    signal.addEventListener('abort', () => { channel.close(); remote.closed(); }, { once: true });
    channel.start();
    await opened.promise;
    return {
        channel, signal, close: () => session.abort(),
        access: (sourceId: string, grants: OfflineGrant[]) => remote.message(['member-access', sourceId], encodeOffline(grants)),
        legacy: (sourceId: string, grants: OfflineGrant[]) => remote.message(['access', sourceId], encodeOffline(grants.map(snapshotOnly))),
        tip: (grant: OfflineGrant) => channel.tip(grant.id, signal),
        read: (grant: OfflineGrant, head: string) => channel.read(grant.id, head, signal),
        async original(grant: OfflineGrant) {
            expect(listed).toEqual([snapshotOnly(grant)]);
            await remote.message(['get', grant.id, grant.head]);
            const reply = replies.shift();
            expect(reply?.fields).toEqual(['data', grant.id, grant.head]);
            return reply?.bytes;
        }
    };
}

async function fixture() {
    // The Mesh owner is deliberately not the vault owner or one of its editors.
    const [admin, owner, node, phone, tablet] = await Promise.all([me(), me(), me(), me(), me()]);
    const pin = { ownerKey: admin.publicKey, networkId: nonce(), roster: true } as const;
    const adminPeer: RosterPeer = { ...pin, key: admin.publicKey, secret: nonce() };
    const member = (id: Identity, kind: RosterPeer['kind']): RosterPeer =>
        ({ ...pin, key: id.publicKey, admission: nonce(), kind, secret: nonce() });
    const source = member(owner, 'desktop');
    const browsers = [source, member(phone, 'mobile'), member(tablet, 'mobile')];
    const { roster } = await publishRoster(admin, pin.networkId, 1, [member(node, 'headless'), ...browsers]);
    const sourceId = nonce(), name = 'Shared', original = await kdbx.save('Original');
    const head = await hash(original);
    const grant = (recipient: Identity, id = nonce(), snapshot = head, shareEdits = true, vault = sourceId) => signOfflineGrant(owner, {
        networkId: pin.networkId, roster: roster.signature, node: node.publicKey,
        recipient: recipient.publicKey, id, sourceId: vault, name, head: snapshot
    }, shareEdits);
    const first = await grant(phone), second = await grant(tablet);
    const profile = mkdtempSync(join(realpathSync(tmpdir()), 'member-roundtrip-'));
    const directory = join(profile, 'store');
    const cleanup = () => rmSync(profile, { recursive: true, force: true });
    function start() {
        const stop = new AbortController();
        const store = openStore(directory);
        const current = () => stop.signal.throwIfAborted();
        const index = offlineIndex(profile, current);
        const service = offlineVaults(store, node, index, stop.signal);
        return {
            admit: () => service.admitted(roster, [adminPeer, ...browsers]),
            connect: (id: Identity) => connect(service, id, stop.signal),
            session: (id: Identity) => service.session(id.publicKey, () => true),
            backup: (bytes: ArrayBuffer, id = sourceId) => service.backup(owner.publicKey, id, bytes,
                () => saveCatalogCopy(store, node, source, { id, name }, bytes, current)),
            [Symbol.dispose]() { stop.abort(); store.close(); }
        };
    }
    try {
        initStore(directory);
        using initial = start();
        await initial.admit();
        const sender = await initial.connect(owner);
        await initial.backup(original);
        await sender.access(sourceId, [first, second]);
        sender.close();
        return { admin, owner, phone, tablet, first, second, original, head, directory, sourceId, grant, start, [Symbol.dispose]: cleanup };
    } catch (error) { cleanup(); throw error; }
}

type Client = Awaited<ReturnType<typeof connect>>;
interface Contribution {
    author: OfflineGrant;
    edit: MemberEdit;
    bytes: ArrayBuffer;
}

async function expectShared(client: Client, grant: OfflineGrant, { author, edit, bytes }: Contribution) {
    const tip = await client.tip(grant);
    expect(tip).toEqual({ grant, author, edit });
    const copy = await client.read(grant, edit.head);
    await verifyMemberEdit(author, edit, copy);
    expect(copy).toEqual(bytes);
    return copy;
}

test('same-base writers see one shared tip, retain both branches and can publish a resolution without the owner', async () => {
    using mesh = await fixture();
    const { phone, tablet, first, second, owner, sourceId, original, head } = mesh;
    const a = await kdbx.save('Phone', original.slice(0));
    const b = await kdbx.save('Tablet', original.slice(0));
    const left = { author: first, edit: await signMemberEdit(phone, first, head, a), bytes: a };
    const right = { author: second, edit: await signMemberEdit(tablet, second, head, b), bytes: b };
    let resolved: Contribution;
    {
        using node = mesh.start();
        await node.admit();
        const p = await node.connect(phone), t = await node.connect(tablet);
        expect(await p.tip(first)).toEqual({ grant: first });
        expect(await t.tip(second)).toEqual({ grant: second });
        await Promise.all([
            p.channel.put(first.id, left.edit, a, p.signal),
            t.channel.put(second.id, right.edit, b, t.signal)
        ]);
        // Either write can win. A storage receipt alone does not identify it.
        const phoneWon = (await p.tip(first))?.edit?.head === left.edit.head;
        const published = phoneWon ? left : right;
        const stale = phoneWon ? right : left;
        const retry = phoneWon ? t : p;
        const phoneCopy = await expectShared(p, first, published);
        const tabletCopy = await expectShared(t, second, published);
        await expect(retry.read(stale.author, stale.edit.head)).rejects.toThrow('unavailable');
        // Both changed the same title. Resolve that field explicitly in a new
        // KDBX based on the other member's downloaded snapshot.
        const copy = phoneWon ? tabletCopy : phoneCopy;
        const current = await kdbx.inspect(copy.slice(0));
        const local = await kdbx.inspect(stale.bytes.slice(0));
        expect(local.id).toBe(current.id);
        const bytes = await kdbx.save([current.title, local.title].sort().join(' + '), copy);
        const edit = await signMemberEdit(phoneWon ? tablet : phone, stale.author, published.edit.head, bytes);
        resolved = { author: stale.author, edit, bytes };
        await retry.channel.put(stale.author.id, edit, bytes, retry.signal);
        await expectShared(p, first, resolved);
        await expectShared(t, second, resolved);
        await expect(retry.read(stale.author, published.edit.head)).rejects.toThrow('unavailable');
    }
    {
        using node = mesh.start();
        await node.admit();
        const reader = await node.connect(phone);
        const restored = await expectShared(reader, first, resolved);
        expect((await kdbx.inspect(restored)).title).toBe('Phone + Tablet');
        // The original vault returns only now. It must still be able to
        // retrieve both concurrent changes, including the one that lost CAS.
        const { channel, signal } = await node.connect(owner);
        const pending = await channel.poll(sourceId, signal);
        expect(pending).toHaveLength(2);
        for (const { author, edit, bytes } of [left, right]) {
            expect(pending).toContainEqual({ id: author.id, ...edit });
            expect(await channel.get(sourceId, author.id, edit.head, signal)).toEqual(bytes);
            await channel.ack(sourceId, author.id, edit.head, signal);
        }
        expect(await channel.poll(sourceId, signal)).toEqual([{ id: resolved.author.id, ...resolved.edit }]);
    }
});

test('offline editor branches survive restart and retire one at a time without replacing the owner download', async () => {
    using mesh = await fixture();
    const { owner, phone, tablet, first, second, sourceId, head, original } = mesh;
    const a = await kdbx.save('Phone 1', original.slice(0));
    const b = await kdbx.save('Phone 2', a.slice(0));
    const c = await kdbx.save('Tablet', original.slice(0));
    const one = await signMemberEdit(phone, first, head, a);
    const two = await signMemberEdit(phone, first, head, b);
    const other = await signMemberEdit(tablet, second, head, c);
    {
        using node = mesh.start();
        await node.admit();
        const left = await node.connect(phone), right = await node.connect(tablet);
        await Promise.all([
            left.channel.put(first.id, one, a, left.signal),
            right.channel.put(second.id, other, c, right.signal)
        ]);
        await left.channel.put(first.id, two, b, left.signal);
        await left.channel.put(first.id, one, a, left.signal); // delivery receipt was lost
        expect(await right.original(second)).toEqual(original);
    }
    {
        using node = mesh.start();
        await node.admit();
        const { channel, signal } = await node.connect(owner);
        const pending = await channel.poll(sourceId, signal);
        expect(pending).toHaveLength(2);
        expect(pending).toContainEqual({ id: first.id, ...one });
        expect(pending).toContainEqual({ id: second.id, ...other });
        const downloaded = await channel.get(sourceId, first.id, one.head, signal);
        await verifyMemberEdit(first, one, downloaded);
        expect(downloaded).toEqual(a);
        await channel.ack(sourceId, first.id, one.head, signal);
        await channel.ack(sourceId, first.id, one.head, signal); // duplicate cannot retire the second edit
        await channel.get(sourceId, second.id, other.head, signal); // disconnected before ACK
    }
    {
        using node = mesh.start();
        await node.admit();
        const { channel, signal } = await node.connect(owner);
        const pending = await channel.poll(sourceId, signal);
        expect(pending).toHaveLength(2);
        for (const [grant, edit, bytes] of [[first, two, b], [second, other, c]] as const) {
            expect(pending).toContainEqual({ id: grant.id, ...edit });
            const downloaded = await channel.get(sourceId, grant.id, edit.head, signal);
            await verifyMemberEdit(grant, edit, downloaded);
            expect(downloaded).toEqual(bytes);
            await channel.ack(sourceId, grant.id, edit.head, signal);
        }
        expect(await channel.poll(sourceId, signal)).toEqual([]);
        const reader = await node.connect(phone);
        expect(await reader.original(first)).toEqual(original);
    }
    // ACKs advance collection, but do not prune any revision from SQLite.
    expect(await checkStore(mesh.directory)).toEqual({
        revisions: 4, bytes: original.byteLength + a.byteLength + b.byteLength + c.byteLength
    });
}, 15_000);

test('a new owner snapshot cannot hide an unapplied edit; ACK hands off to the renewed snapshot', async () => {
    using mesh = await fixture();
    const { owner, phone, first, original, head, sourceId } = mesh;
    using node = mesh.start();
    await node.admit();
    const editor = await node.connect(phone);
    const bytes = await kdbx.save('Phone edit', original.slice(0));
    const edit = await signMemberEdit(phone, first, head, bytes);
    await editor.channel.put(first.id, edit, bytes, editor.signal);
    await expectShared(editor, first, { author: first, edit, bytes });
    const issuer = await node.connect(owner);
    const later = await kdbx.save('Concurrent owner edit', original.slice(0));
    await node.backup(later);
    // The old grant no longer applies. Access resumes only after the original
    // device explicitly authorizes the latest snapshot on the same route.
    expect(await issuer.channel.poll(sourceId, issuer.signal)).toEqual([]);
    expect(await editor.tip(first)).toBeUndefined();
    const renewed = await mesh.grant(phone, first.id, await hash(later));
    await issuer.access(sourceId, [renewed]);
    expect(await editor.original(renewed)).toEqual(later);
    await expectShared(editor, renewed, { author: renewed, edit, bytes });
    expect(await issuer.channel.poll(sourceId, issuer.signal)).toEqual([{ id: first.id, ...edit }]);
    const branch = await issuer.channel.get(sourceId, first.id, edit.head, issuer.signal);
    await verifyMemberEdit(renewed, edit, branch);
    expect(branch).toEqual(bytes);
    await issuer.channel.ack(sourceId, first.id, edit.head, issuer.signal);
    expect(await editor.tip(renewed)).toEqual({ grant: renewed });
    await expect(editor.read(renewed, edit.head)).rejects.toThrow('unavailable');
});

test('late legacy frames preserve existing rights; a fresh snapshot-only grant exposes only the original', async () => {
    using mesh = await fixture();
    const { phone, tablet, owner, first, second, sourceId, original, head } = mesh;
    using node = mesh.start();
    await node.admit();
    const writer = await node.connect(phone), reader = await node.connect(tablet);
    const bytes = await kdbx.save('New version', original.slice(0));
    const edit = await signMemberEdit(phone, first, head, bytes);
    await writer.channel.put(first.id, edit, bytes, writer.signal);
    await expectShared(reader, second, { author: first, edit, bytes });
    const issuer = await node.connect(owner);
    await issuer.legacy(sourceId, [first, second]);
    await expectShared(reader, second, { author: first, edit, bytes });
    const downgraded = await mesh.grant(tablet, second.id, head, false);
    await issuer.legacy(sourceId, [first, downgraded]);
    expect(await reader.original(downgraded)).toEqual(original);
    expect(await reader.tip(downgraded)).toBeUndefined();
    await expect(reader.read(downgraded, edit.head)).rejects.toThrow('unavailable');
    await expectShared(writer, first, { author: first, edit, bytes });
});

test('a re-signed grant keeps the same head, and withdrawing only the author stops distribution', async () => {
    using mesh = await fixture();
    const { phone, tablet, owner, first, second, sourceId, original, head } = mesh;
    using node = mesh.start();
    await node.admit();
    const writer = await node.connect(phone), reader = await node.connect(tablet);
    const bytes = await kdbx.save('Phone edit', original.slice(0));
    const edit = await signMemberEdit(phone, first, head, bytes);
    await writer.channel.put(first.id, edit, bytes, writer.signal);
    const issuer = await node.connect(owner);
    const renewed = await mesh.grant(phone, first.id);
    await issuer.access(sourceId, [renewed, second]);
    await expectShared(reader, second, { author: renewed, edit, bytes });
    await issuer.access(sourceId, [second]);
    expect(await writer.tip(first)).toBeUndefined();
    expect(await reader.tip(second)).toEqual({ grant: second });
    await expect(reader.read(second, edit.head)).rejects.toThrow('unavailable');
    expect(await reader.original(second)).toEqual(original);
});

test('only a subscribed editor sees its co-editors, including withdrawals without a new snapshot list', async () => {
    using mesh = await fixture();
    const { admin, owner, phone, tablet, first, second, sourceId } = mesh;
    using node = mesh.start();
    await node.admit();
    async function open(peer: Identity) {
        const session = node.session(peer);
        const frames: { fields: string[]; bytes?: ArrayBuffer; signal?: AbortSignal }[] = [];
        session.ready(async (fields, bytes, signal) => { frames.push({ fields, bytes, signal }); });
        await session.message(['member-watch']); // ignored before negotiation
        await session.message(['member-hello']);
        await session.message(['member-watch', first.id]);
        await session.message(['member-watch'], encodeOffline([]));
        expect(frames.map(f => f.fields)).toEqual([['list'], ['member-ready']]);
        frames.length = 0;
        return { frames, watch: () => session.message(['member-watch']), close: session.closed };
    }
    const client = await open(phone), legacy = await open(tablet), unrelated = await open(admin);
    await unrelated.watch();
    await client.watch();
    await client.watch();
    const { frames } = client;
    const header = ['member-peers', first.id, first.signature];
    expect(frames.map(f => f.fields)).toEqual([header]);
    expect(decodeOffline(frames[0].bytes)).toEqual([tablet.publicKey]);
    const issuer = await node.connect(owner);
    await issuer.access(sourceId, [first, await mesh.grant(tablet, second.id)]);
    expect(frames).toHaveLength(1); // re-signing a peer leaves the directory unchanged
    await issuer.access(sourceId, [first]);
    expect(frames[0].signal?.aborted).toBe(true);
    expect(frames[1].fields).toEqual(header);
    expect(decodeOffline(frames[1].bytes)).toEqual([]);
    // Identical encrypted bytes at a different source never join the two audiences.
    const separate = nonce();
    await node.backup(mesh.original, separate);
    await issuer.access(separate, [await mesh.grant(tablet, nonce(), mesh.head, true, separate)]);
    expect(frames).toHaveLength(2);
    await issuer.access(separate, []);
    await issuer.access(sourceId, [first, second]);
    expect(frames[1].signal?.aborted).toBe(true);
    expect(decodeOffline(frames[2].bytes)).toEqual([tablet.publicKey]);
    const snapshot = await mesh.grant(tablet, second.id, mesh.head, false);
    await issuer.legacy(sourceId, [first, snapshot]);
    expect(frames[2].signal?.aborted).toBe(true);
    expect(decodeOffline(frames[3].bytes)).toEqual([]);
    expect(legacy.frames.every(f => f.fields[0] === 'list')).toBe(true);
    await legacy.watch(); // a snapshot-only recipient cannot inspect the editors
    expect(legacy.frames.every(f => f.fields[0] === 'list')).toBe(true);
    await issuer.access(sourceId, [second]);
    expect(frames[3].signal?.aborted).toBe(true);
    expect(frames[4].fields).toEqual(['list']);
    expect(decodeOffline(frames[4].bytes)).toEqual([]);
    await issuer.access(sourceId, [first, second]);
    expect(frames.slice(5).map(f => f.fields)).toEqual([['list'], header]);
    expect(unrelated.frames).toEqual([]);
    client.close();
    expect(frames.at(-1)?.signal?.aborted).toBe(true);
});

test('Mesh ownership grants no access to another member’s upload or pending receipt', async () => {
    using mesh = await fixture();
    const { admin, owner, phone, first, head, sourceId } = mesh;
    using node = mesh.start();
    await node.admit();
    const outsider = await node.connect(admin);
    const bytes = await kdbx.save('Private edit', mesh.original.slice(0));
    const edit = await signMemberEdit(phone, first, head, bytes);
    await expect(outsider.channel.put(first.id, edit, bytes, outsider.signal)).rejects.toThrow('not stored');
    const editor = await node.connect(phone);
    await editor.channel.put(first.id, edit, bytes, editor.signal);
    expect(await outsider.tip(first)).toBeUndefined();
    await expect(outsider.read(first, edit.head)).rejects.toThrow('unavailable');
    expect(await outsider.channel.poll(sourceId, outsider.signal)).toEqual([]);
    await expect(outsider.channel.get(sourceId, first.id, edit.head, outsider.signal)).rejects.toThrow('unavailable');
    await outsider.channel.ack(sourceId, first.id, edit.head, outsider.signal);
    const issuer = await node.connect(owner);
    expect(await issuer.channel.poll(sourceId, issuer.signal)).toEqual([{ id: first.id, ...edit }]);
    await issuer.access(sourceId, []);
    expect(await editor.tip(first)).toBeUndefined();
    await expect(editor.read(first, edit.head)).rejects.toThrow('unavailable');
    await expect(editor.channel.put(first.id, edit, bytes, editor.signal)).rejects.toThrow('not stored');
    expect(await issuer.channel.poll(sourceId, issuer.signal)).toEqual([]);
    await expect(issuer.channel.get(sourceId, first.id, edit.head, issuer.signal)).rejects.toThrow('unavailable');
});
