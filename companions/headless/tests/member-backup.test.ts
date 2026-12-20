import { beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash, nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, type DeviceRoster, type RosterPeer } from '@keewebx/mesh';
import { encodeOffline, signMemberEdit, signOfflineGrant, type MemberEdit, type OfflineGrant } from '@keewebx/sync/offline';
import { me } from '../../../shared/p2p/tests/link';
import { saveCatalogCopy } from '../src/catalog-backup';
import { StorageError } from '../src/errors';
import { kdbxBackups, type KdbxBackup } from '../src/kdbx-backups';
import { memberBackups } from '../src/member-backup';
import { offlineIndex } from '../src/offline-index';
import { offlineVaults } from '../src/offline-vaults';
import { checkStore, initStore, openStore, rebuildStore, storeStatus } from '../src/store';
import { kdbx } from './volume-kdbx.mjs';

const current = () => {};
let owner: Identity, node: Identity, phone: Identity;
let source: RosterPeer, client: RosterPeer, roster: DeviceRoster;
let grant: OfflineGrant, one: MemberEdit, two: MemberEdit;
let original: ArrayBuffer, first: ArrayBuffer, second: ArrayBuffer;

beforeAll(async () => {
    [owner, node, phone] = await Promise.all([me(), me(), me()]);
    const pin = { networkId: nonce(), ownerKey: owner.publicKey, roster: true } as const;
    source = { ...pin, key: owner.publicKey, secret: nonce() };
    client = { ...pin, key: phone.publicKey, secret: nonce(), kind: 'mobile', admission: nonce() };
    const server = { ...pin, key: node.publicKey, secret: nonce(), kind: 'headless', admission: nonce() } as const;
    ({ roster } = await publishRoster(owner, pin.networkId, 1, [server, client]));
    original = await kdbx.save('Original');
    first = await kdbx.save('First', original.slice(0));
    second = await kdbx.save('Second', first.slice(0));
    grant = await signOfflineGrant(owner, {
        networkId: pin.networkId, roster: roster.signature, node: node.publicKey, recipient: phone.publicKey,
        sourceId: nonce(), id: nonce(), name: 'Travel', head: await hash(original)
    }, true);
    one = await signMemberEdit(phone, grant, grant.head, first);
    two = await signMemberEdit(phone, grant, one.head, second);
});

async function fixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'member-backup-'));
    const profile = join(root, 'profile'), directory = join(root, 'store'), files = join(root, 'backups');
    const database = join(directory, 'revisions.sqlite');
    mkdirSync(profile, { mode: 0o700 });
    initStore(directory);
    let store = openStore(directory);
    const backup = kdbxBackups(files, profile, directory, () => {});
    await saveCatalogCopy(store, node, source, { id: grant.sourceId, name: grant.name }, original, current, backup);
    return {
        root, files, profile, directory, backup,
        get store() { return store; },
        backups: (publish: KdbxBackup = backup) => memberBackups(store, node, publish)!,
        restart(sql?: string) {
            store.close();
            if (sql) {
                const db = new Database(database, { readwrite: true });
                try { db.exec(sql); } finally { db.close(); }
            }
            store = openStore(directory);
        },
        [Symbol.dispose]() { store.close(); rmSync(root, { recursive: true }); }
    };
}

test('a format-1 store upgrades on the first member edit and keeps both histories and the pending queue on rebuild', async () => {
    using env = await fixture();
    env.restart('DROP TABLE receipts; PRAGMA user_version=1');
    expect(await checkStore(env.directory)).toEqual({ revisions: 1, bytes: original.byteLength });
    const backups = env.backups();
    expect(await backups.save(grant, one, first, current, [grant])).toBe('saved');
    expect(await backups.save(grant, two, second, current, [grant])).toBe('saved');
    const pending = await backups.pending(grant, current);
    expect(pending?.bytes).toEqual(first);
    pending!.acknowledge();
    env.restart();
    const restarted = env.backups();
    expect(await restarted.save(grant, one, first, current, [grant])).toBe('unchanged');
    const files = readdirSync(env.files).filter(file => file.endsWith('.kdbx')).sort();
    expect(files).toEqual([expect.stringMatching(/^Member [a-f0-9]{12} - Travel\.kdbx$/), 'Travel.kdbx']);
    expect(Uint8Array.from(readFileSync(join(env.files, files[0]))).buffer).toEqual(second);
    expect(Uint8Array.from(readFileSync(join(env.files, files[1]))).buffer).toEqual(original);
    const rebuilt = join(env.root, 'rebuilt');
    expect(await rebuildStore(env.directory, rebuilt)).toEqual({
        revisions: 3, bytes: original.byteLength + first.byteLength + second.byteLength
    });
    const copy = openStore(rebuilt);
    try {
        const restored = memberBackups(copy, node)!;
        expect((await restored.pending(grant, current))?.bytes).toEqual(second);
        expect(await restored.shared(grant, [grant])?.read(current)).toEqual(second);
        expect(storeStatus(rebuilt)).toMatchObject({ vaults: 2, revisions: 3 });
    } finally { copy.close(); }
});

test('a late withdrawal rolls back the revision, receipt, queue and published tip together', async () => {
    using env = await fixture();
    const index = env.store.memberEdits!;
    const append = index.append;
    index.append = (snapshot, member) => append(snapshot, member, () => { throw new StorageError('access-denied'); });
    await expect(env.backups().save(grant, one, first, current, [grant])).rejects.toThrow('access-denied');
    env.restart();
    expect(await checkStore(env.directory)).toEqual({ revisions: 1, bytes: original.byteLength });
    expect(await env.backups().pending(grant, current)).toBeUndefined();
    expect(env.backups().shared(grant, [grant])).toBeUndefined();
    expect(await env.backups().save(grant, one, first, current, [grant])).toBe('saved');
    expect(await env.backups().shared(grant, [grant])?.read(current)).toEqual(first);
});

async function session(env: Awaited<ReturnType<typeof fixture>>, backup: KdbxBackup) {
    const stop = new AbortController();
    const index = offlineIndex(env.profile, current);
    const events: string[] = [];
    const service = offlineVaults(env.store, node, index, stop.signal, name => events.push(name), backup);
    const issuer = service.session(owner.publicKey, () => true);
    const receiver = service.session(phone.publicKey, () => true);
    const frames: string[][] = [];
    issuer.ready(async () => {});
    receiver.ready(async fields => { if (fields[0] !== 'list') frames.push(fields); });
    await issuer.message(['member-hello']);
    await service.admitted(roster, [source, client]);
    await issuer.message(['member-access', grant.sourceId], encodeOffline([grant]));
    expect(index.read()).toEqual([grant]);
    return {
        frames, events,
        hello: () => receiver.message(['member-hello']),
        put: (edit: MemberEdit, data: ArrayBuffer) =>
            receiver.message(['member-put', grant.id, edit.base, edit.head, edit.signature], data),
        read: () => receiver.message(['member-read', grant.id, one.head]),
        tip: () => receiver.message(['member-tip', grant.id]),
        revoke: () => issuer.message(['member-access', grant.sourceId], encodeOffline([])),
        [Symbol.dispose]() { stop.abort(); }
    };
}

test('no member receipts before hello, after an invalid upload or until an interrupted file export is repaired', async () => {
    using env = await fixture();
    let exporting = false;
    using link = await session(env, async copy => {
        if (!exporting) throw new StorageError('storage-full');
        await env.backup(copy);
    });
    await link.put(one, first);
    expect(link.frames).toEqual([]);
    await link.hello();
    expect(link.frames.shift()).toEqual(['member-ready']);
    const invalid = new ArrayBuffer(32);
    const invalidEdit = await signMemberEdit(phone, grant, grant.head, invalid);
    for (const [edit, data] of [[invalidEdit, invalid], [one, second], [{ ...one, base: nonce() }, first]] as const) {
        await link.put(edit, data);
        expect(link.frames.shift()).toEqual(['member-failed', grant.id, edit.head]);
    }
    expect(storeStatus(env.directory).revisions).toBe(1);
    await link.put(one, first);
    expect(link.frames.shift()).toEqual(['member-failed', grant.id, one.head]);
    expect(storeStatus(env.directory).revisions).toBe(2);
    exporting = true;
    await link.put(one, first);
    expect(link.frames.shift()).toEqual(['member-stored', grant.id, one.head]);
    expect(link.events).toContain('member.failed');
    expect(link.events).toContain('member.unchanged');
    expect(storeStatus(env.directory).revisions).toBe(2);
    expect(readdirSync(env.files).filter(file => file.endsWith('.kdbx'))).toHaveLength(2);
});

test('revocation while reading SQLite prevents a member-copy response from escaping', async () => {
    using env = await fixture();
    const index = env.store.memberEdits!;
    const read = index.read;
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let pause = false;
    index.read = async (...args) => {
        if (pause) {
            started.resolve();
            await release.promise;
        }
        return read(...args);
    };
    using link = await session(env, env.backup);
    await link.hello();
    await link.put(one, first);
    expect(link.frames.at(-1)).toEqual(['member-stored', grant.id, one.head]);
    pause = true;
    const reading = link.read();
    await started.promise;
    await link.revoke();
    release.resolve();
    await reading;
    expect(link.frames.at(-1)).toEqual(['member-gone', grant.id, one.head]);
    expect(link.frames.some(([kind]) => kind === 'member-copy')).toBe(false);
});

test('a failed file export cannot turn into a tip receipt, even across restart', async () => {
    using env = await fixture();
    const full = async () => { throw new StorageError('storage-full'); };
    {
        using link = await session(env, full);
        await link.hello();
        await link.put(one, first);
        expect(link.frames.at(-1)).toEqual(['member-failed', grant.id, one.head]);
        await link.tip();
        expect(link.frames.at(-1)).toEqual(['member-gone', grant.id]);
        await link.read();
        expect(link.frames.at(-1)).toEqual(['member-gone', grant.id, one.head]);
        await expect(env.backups(full).pending(grant, current)).rejects.toThrow('storage-full');
    }
    env.restart();
    let writable = false;
    using link = await session(env, async copy => writable ? env.backup(copy) : full());
    await link.hello();
    await link.tip();
    expect(link.frames.at(-1)).toEqual(['member-gone', grant.id]);
    writable = true;
    await link.tip();
    expect(link.frames.at(-1)).toEqual(['member-tip', grant.id]);
    await link.read();
    expect(link.frames.at(-1)).toEqual(['member-copy', grant.id, one.head]);
    const file = readdirSync(env.files).find(name => name.startsWith('Member '));
    expect(Uint8Array.from(readFileSync(join(env.files, file!))).buffer).toEqual(first);
    expect(storeStatus(env.directory).revisions).toBe(2);
});

for (const [part, damage] of [
    ['source', "UPDATE member_edits SET recipient='invalid'"],
    ['signature', "UPDATE member_edits SET signature='invalid'"],
    ['index', 'DROP TABLE member_tips'],
    ['receipt', 'DELETE FROM receipts WHERE revisionId IN (SELECT revisionId FROM member_edits)']
] as const) {
    test('a damaged member ' + part + ' fails integrity checks and cannot produce a replay receipt', async () => {
        using env = await fixture();
        await env.backups().save(grant, one, first, current, [grant]);
        env.restart(damage);
        await expect(checkStore(env.directory)).rejects.toThrow('integrity');
        await expect(env.backups().save(grant, one, first, current, [grant])).rejects.toThrow('integrity');
    });
}

for (const skipped of [false, true]) {
    test('an owner ACK cannot expose a pre-merge snapshot across restart, skipped intermediate upload: ' + skipped, async () => {
        using env = await fixture();
        const { id, sourceId } = grant;
        const beforeMerge = await kdbx.save('Owner before merge', original.slice(0));
        const merged = await kdbx.save('Owner merge', first.slice(0));
        const latest = skipped ? await kdbx.save('Later save', merged.slice(0)) : merged;
        const index = offlineIndex(env.profile, current);
        function start() {
            const stop = new AbortController();
            const service = offlineVaults(env.store, node, index, stop.signal);
            const issuer = service.session(owner.publicKey, () => true);
            issuer.ready(async () => {});
            return {
                async admit() {
                    await service.admitted(roster, [source, client]);
                    await issuer.message(['member-hello']);
                },
                async publish(bytes: ArrayBuffer) {
                    const { signature, edits, owner: key, ...fields } = grant;
                    const updated = await signOfflineGrant(owner, { ...fields, head: await hash(bytes) }, true);
                    await service.backup(owner.publicKey, sourceId, bytes, () =>
                        saveCatalogCopy(env.store, node, source, { id: sourceId, name: grant.name }, bytes, current));
                    await issuer.message(['member-access', sourceId], encodeOffline([updated]));
                    expect(index.read()).toEqual([updated]);
                    return updated;
                },
                ack: (head: string) => issuer.message(['member-ack', sourceId, id, one.head, head]),
                [Symbol.dispose]() { stop.abort(); }
            };
        }
        let stale: OfflineGrant;
        {
            using initial = start();
            await initial.admit();
            await initial.publish(original);
            await env.backups().save(grant, one, first, current, [grant]);
            stale = await initial.publish(beforeMerge);
            await initial.ack('invalid');
            expect((await env.backups().pending(stale, current))?.bytes).toEqual(first);
            await initial.ack(await hash(merged));
            expect(await env.backups().pending(stale, current)).toBeUndefined();
            expect(await env.backups().shared(stale, [stale])?.read(current)).toEqual(first);
        }
        env.restart();
        using recovered = start();
        await recovered.admit();
        expect(index.read()).toEqual([stale]);
        await recovered.ack(stale.head); // a duplicate must not rewrite the original ACK
        const resigned = await recovered.publish(beforeMerge);
        expect(await env.backups().shared(resigned, [resigned])?.read(current)).toEqual(first);
        const final = await recovered.publish(latest);
        expect(env.backups().shared(final, [final])).toBeUndefined();
        expect(await env.backups().pending(final, current)).toBeUndefined();
    });
}
