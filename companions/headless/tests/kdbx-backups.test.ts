import { beforeAll, expect, test } from 'bun:test';
import {
    linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
    rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce, type Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { ownerTag } from '@keewebx/sync/catalog';
import { checkStore, initStore, openStore, storeReceipt, storeStatus, storeVaultHistory } from '../src';
import { openProfile } from '../src/profile';
import { saveCatalogCopy } from '../src/catalog-backup';
import { publishKdbx } from '../src/files';
import { kdbxBackups, KdbxBackupError, type KdbxBackup } from '../src/kdbx-backups';
import { kdbx } from './volume-kdbx.mjs';

const offer = { name: 'Travel', id: nonce() };
const current = () => {};
const device = () => generateIdentity().then(identity);
let local: Identity, peer: Pair, vaultId: string;
let first: ArrayBuffer, second: ArrayBuffer;

beforeAll(async () => {
    local = await device();
    peer = { key: (await device()).publicKey, secret: nonce() };
    vaultId = await ownerTag(peer, offer.id);
    first = await kdbx.save('First');
    second = await kdbx.save('Second', first.slice(0));
});

function fixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'kdbx-backups-'));
    const profile = join(root, 'profile'), directory = join(root, 'store');
    const backups = join(root, 'keewebx-db', 'backups');
    mkdirSync(profile, { mode: 0o700 });
    initStore(directory);
    let store = openStore(directory);
    const events: string[] = [];
    const publisher = () => kdbxBackups(backups, profile, directory, event => events.push(event));
    let backup = publisher();
    return {
        root, backups, directory, events,
        path: join(backups, 'Travel.kdbx'),
        files: () => readdirSync(backups).filter(name => name.endsWith('.kdbx')).sort(),
        get store() { return store; },
        get backup() { return backup; },
        save(bytes: ArrayBuffer, selected = offer, sender = peer, publish = backup) {
            return saveCatalogCopy(store, local, sender, selected, bytes, current, publish);
        },
        restart() {
            store.close();
            store = openStore(directory);
            backup = publisher();
        },
        [Symbol.dispose]() {
            store.close();
            rmSync(root, { recursive: true });
        }
    };
}

const read = (path: string) => Uint8Array.from(readFileSync(path)).buffer;

for (const stage of ['receiving', 'before-commit', 'before-rename', 'before-confirm']) {
    test('Headless resumes after SIGKILL at ' + stage + ' without losing or duplicating a version', async () => {
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'catalog-restart-'));
        const directory = join(root, 'store'), backups = join(root, 'backups');
        const file = join(backups, 'Travel.kdbx');
        const input = join(root, 'incoming.kdbx');
        const secret = nonce();
        function deliver(point: string) {
            const child = Bun.spawnSync([process.execPath, '--no-install', join(import.meta.dir, 'interrupt-catalog.ts'),
                root, point], { stdin: Buffer.from(JSON.stringify({ offer, secret })), timeout: 10000 });
            expect(child.stderr.toString()).toBe('');
            if (point === 'confirmed') expect(child.exitCode).toBe(0);
            else expect(child.signalCode).toBe('SIGKILL');
            expect(child.stdout.toString()).toBe(point);
        }
        try {
            initStore(directory);
            await openProfile(join(root, 'profile'), true);
            const { local: sender } = await openProfile(join(root, 'sender'), true);
            const id = await ownerTag({ key: sender.publicKey, secret }, offer.id);
            writeFileSync(input, Buffer.from(first));
            deliver('confirmed');
            const [base] = (await storeVaultHistory(directory, id)).heads;
            const original = await storeReceipt(directory, id, base);
            writeFileSync(input, Buffer.from(second));
            deliver(stage);
            const published = stage === 'before-confirm';
            const committed = published || stage === 'before-rename';
            expect(read(file)).toEqual(published ? second : first);
            expect((await kdbx.inspect(read(file))).title).toBe(published ? 'Second' : 'First');
            // Use the normal startup path, including SQLite rollback, before any redelivery.
            const reopened = openStore(directory);
            reopened.close();
            expect((await checkStore(directory)).revisions).toBe(committed ? 2 : 1);
            const [previous] = (await storeVaultHistory(directory, id)).heads;
            const receipt = await storeReceipt(directory, id, previous);
            expect(previous === base).toBe(!committed);
            deliver('confirmed');
            const [latest] = (await storeVaultHistory(directory, id)).heads;
            expect(latest).not.toBe(base);
            if (committed) expect(latest).toBe(previous);
            expect(await storeReceipt(directory, id, previous)).toEqual(receipt);
            expect(await storeReceipt(directory, id, base)).toEqual(original);
            expect(await storeVaultHistory(directory, id)).toEqual({ heads: [latest], missing: [], pending: [] });
            expect((await checkStore(directory)).revisions).toBe(2);
            expect(read(file)).toEqual(second);
            expect(await kdbx.inspect(read(file))).toMatchObject({ title: 'Second', history: ['First'] });
        } finally { rmSync(root, { recursive: true }); }
    }, 35000);
}

test('a restarted node advances the same KDBX across a rename and retains both SQLite revisions', async () => {
    using env = fixture();
    expect(await env.save(first)).toBe('saved');
    expect(lstatSync(env.backups).mode & 0o777).toBe(0o700);
    expect(lstatSync(env.path).mode & 0o777).toBe(0o600);
    expect(read(env.path)).toEqual(first);
    const original = await kdbx.inspect(read(env.path));
    expect(original).toMatchObject({ title: 'First', history: [] });
    const [base] = await env.store.list(vaultId);
    env.restart();
    expect(await env.save(second, { ...offer, name: 'Renamed' })).toBe('saved');
    expect(env.files()).toEqual(['Travel.kdbx']);
    expect(read(env.path)).toEqual(second);
    expect(await kdbx.inspect(read(env.path))).toEqual({ id: original.id, title: 'Second', history: ['First'] });
    const history = await storeVaultHistory(env.directory, vaultId);
    expect(history.heads).toHaveLength(1);
    expect((await env.store.read(vaultId, base.revisionId))?.bytes).toEqual(first);
    expect((await env.store.read(vaultId, history.heads[0]))?.bytes).toEqual(second);
    expect(storeStatus(env.directory)).toMatchObject({ vaults: 1, revisions: 2 });
});

test('an unchanged sync upgrades a SQLite-only backup, skips an intact file and restores a missing one', async () => {
    using env = fixture();
    expect(await saveCatalogCopy(env.store, local, peer, offer, first, current)).toBe('saved');
    env.restart();
    expect(await env.save(first)).toBe('unchanged');
    expect(read(env.path)).toEqual(first);
    const { ino, mtimeNs } = lstatSync(env.path, { bigint: true });
    expect(await env.save(first)).toBe('unchanged');
    expect(lstatSync(env.path, { bigint: true })).toMatchObject({ ino, mtimeNs });
    unlinkSync(env.path);
    env.restart();
    expect(await env.save(first, { ...offer, name: 'New name' })).toBe('unchanged');
    expect(read(env.path)).toEqual(first);
    expect(env.events).toEqual(['kdbx.updated', 'kdbx.current', 'kdbx.updated']);
    expect(storeStatus(env.directory).revisions).toBe(1);
});

test('same-name offers from the same or another member stay separate from an unowned file', async () => {
    using env = fixture();
    mkdirSync(env.backups, { recursive: true, mode: 0o700 });
    writeFileSync(env.path, Buffer.from(second), { mode: 0o600 });
    const other = { key: (await device()).publicKey, secret: nonce() };
    const another = { ...offer, id: nonce() };
    await env.save(first, another);
    const target = env.files().find(file => file !== 'Travel.kdbx');
    expect(target).toBeDefined();
    await Promise.all([env.save(first), env.save(first, offer, other)]);
    const files = env.files();
    expect(files).toHaveLength(4);
    for (const file of files) expect(read(join(env.backups, file))).toEqual(file === 'Travel.kdbx' ? second : first);
    env.restart();
    await env.save(second, { ...another, name: 'Different' });
    expect(env.files()).toEqual(files);
    for (const file of files) {
        expect(read(join(env.backups, file))).toEqual(file === 'Travel.kdbx' || file === target ? second : first);
    }
    expect(storeStatus(env.directory)).toMatchObject({ vaults: 3, revisions: 4 });
});

test('a user edit blocks replacement without losing the incoming revision or duplicating it on retry', async () => {
    using env = fixture();
    await env.save(first);
    const edited = await kdbx.save('User edit', first.slice(0));
    writeFileSync(env.path, Buffer.from(edited));
    await expect(env.save(second)).rejects.toBeInstanceOf(KdbxBackupError);
    expect(read(env.path)).toEqual(edited);
    expect(env.events.at(-1)).toBe('kdbx.failed');
    expect(storeStatus(env.directory).revisions).toBe(2);
    renameSync(env.path, join(env.root, 'user.kdbx'));
    expect(await env.save(second)).toBe('unchanged');
    expect(read(env.path)).toEqual(second);
    expect(storeStatus(env.directory).revisions).toBe(2);
});

test('special and long Unicode names remain simple filenames inside the backup directory', async () => {
    using env = fixture();
    for (const name of ['../A\\B:\u202e?*.KDBX', '...  ', '💾'.repeat(90)]) {
        await env.save(first, { id: nonce(), name });
    }
    expect(env.files()).toHaveLength(3);
    expect(env.files()).toContain('Vault.kdbx');
    for (const file of env.files()) {
        expect(file).not.toMatch(/^[.\s]|[\\:*?"<>|\u202e\ufffd]|\.kdbx\.kdbx$/i);
        expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255);
        expect(read(join(env.backups, file))).toEqual(first);
    }
});

for (const [kind, link] of [['symbolic', symlinkSync], ['hard', linkSync]] as const) {
    test('a ' + kind + ' link in place of a managed file blocks publication even for known bytes', async () => {
        using env = fixture();
        await env.save(first);
        const outside = join(env.root, 'original.kdbx');
        renameSync(env.path, outside);
        link(outside, env.path);
        await expect(env.save(second)).rejects.toMatchObject({ code: 'unsafe-path' });
        expect(read(outside)).toEqual(first);
        expect(read(env.path)).toEqual(first);
        expect(lstatSync(env.path).isSymbolicLink()).toBe(kind === 'symbolic');
    });
}

test('cancelling after the staged write preserves the previous file and removes the temporary copy', async () => {
    using env = fixture();
    await env.save(first);
    const before = readdirSync(env.backups).sort();
    const previous = lstatSync(env.path, { bigint: true });
    await expect(publishKdbx(env.path, new Uint8Array(second), () => {
        expect(read(env.path)).toEqual(first);
        const staged = readdirSync(env.backups).filter(name => !before.includes(name));
        expect(staged).toHaveLength(1);
        expect(read(join(env.backups, staged[0]))).toEqual(second);
        throw Error('publication cancelled');
    }, previous)).rejects.toThrow('publication cancelled');
    expect(read(env.path)).toEqual(first);
    expect(lstatSync(env.path, { bigint: true }).ino).toBe(previous.ino);
    expect(readdirSync(env.backups).sort()).toEqual(before);
});

test('a concurrent replacement after validation wins over a pending update', async () => {
    using env = fixture();
    await env.save(first);
    const before = readdirSync(env.backups).sort();
    const previous = lstatSync(env.path, { bigint: true });
    const replacement = join(env.root, 'edited.kdbx');
    const edited = await kdbx.save('Independent edit', first.slice(0));
    writeFileSync(replacement, Buffer.from(edited), { mode: 0o600 });
    await expect(publishKdbx(env.path, new Uint8Array(second), () => {
        renameSync(replacement, env.path);
    }, previous)).rejects.toMatchObject({ code: 'store-changed' });
    expect(read(env.path)).toEqual(edited);
    expect(readdirSync(env.backups).sort()).toEqual(before);
});

test('the first publication never replaces a destination created while flushing the copy', async () => {
    using env = fixture();
    mkdirSync(env.backups, { recursive: true, mode: 0o700 });
    await expect(publishKdbx(env.path, new Uint8Array(second), () => {
        writeFileSync(env.path, Buffer.from(first), { flag: 'wx', mode: 0o600 });
    })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(read(env.path)).toEqual(first);
    expect(readdirSync(env.backups)).toEqual(['Travel.kdbx']);
});

test('a substituted temporary file is neither published nor deleted by cleanup', async () => {
    using env = fixture();
    mkdirSync(env.backups, { recursive: true, mode: 0o700 });
    let substituted = '';
    await expect(publishKdbx(env.path, new Uint8Array(second), () => {
        const [name] = readdirSync(env.backups);
        substituted = join(env.backups, name);
        renameSync(substituted, join(env.root, 'staged.kdbx'));
        writeFileSync(substituted, Buffer.from(first), { flag: 'wx', mode: 0o600 });
    })).rejects.toMatchObject({ code: 'store-changed' });
    expect(read(substituted)).toEqual(first);
    expect(lstatSync(env.path, { throwIfNoEntry: false })).toBeUndefined();
});

test('a queued save waits for publication of its own predecessor without delaying another vault', async () => {
    using env = fixture();
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const slow: KdbxBackup = async copy => {
        started.resolve();
        await release.promise;
        await env.backup(copy);
    };
    const earlier = env.save(first, offer, peer, slow);
    await started.promise;
    const later = env.save(second);
    try {
        await env.save(first, { id: nonce(), name: 'Work' });
        expect(env.files()).toEqual(['Work.kdbx']);
        expect(await env.store.list(vaultId)).toHaveLength(1);
    } finally {
        release.resolve();
        await Promise.all([earlier, later]);
    }
    expect(read(env.path)).toEqual(second);
    expect((await storeVaultHistory(env.directory, vaultId)).heads).toHaveLength(1);
    expect(storeStatus(env.directory)).toMatchObject({ vaults: 2, revisions: 3 });
});
