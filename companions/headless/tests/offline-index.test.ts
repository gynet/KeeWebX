import { expect, test } from 'bun:test';
import {
    chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
    rmSync, symlinkSync, truncateSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { signOfflineGrant, verifyOfflineGrant } from '@keewebx/sync/offline';
import { offlineIndex } from '../src/offline-index';

const device = () => generateIdentity().then(identity);
const [owner, node, recipient] = await Promise.all([device(), device(), device()]);
const grant = await signOfflineGrant(owner, {
    node: node.publicKey, recipient: recipient.publicKey, networkId: nonce(), roster: nonce() + nonce(),
    sourceId: nonce(), id: nonce(), name: '旅行 🔑', head: nonce()
});
const current = () => {};

function fixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'offline-grants-'));
    const profile = join(root, 'profile');
    mkdirSync(profile, { mode: 0o700 });
    const file = join(profile, 'offline-index.json');
    return {
        root, profile, file, index: offlineIndex(profile, current),
        [Symbol.dispose]() { rmSync(root, { recursive: true }); }
    };
}

test('a fresh profile reads empty, survives restart and clears the cache without touching backups', async () => {
    using env = fixture();
    const backup = join(env.profile, 'backup.kdbx');
    writeFileSync(backup, 'unchanged', { mode: 0o600 });
    expect(env.index.read()).toEqual([]);
    env.index.write([grant]);
    expect(lstatSync(env.file).mode & 0o777).toBe(0o600);
    const reopened = offlineIndex(env.profile, current);
    const [copy] = reopened.read();
    expect(await verifyOfflineGrant(copy)).toEqual(grant);
    copy.name = 'local edit';
    expect(reopened.read()).toEqual([grant]);
    reopened.write([]);
    expect(offlineIndex(env.profile, current).read()).toEqual([]);
    expect(readdirSync(env.profile)).toEqual(['backup.kdbx']);
    expect(readFileSync(backup, 'utf8')).toBe('unchanged');
});

test('a stopped publication leaves neither old grants nor a partially written replacement', () => {
    using env = fixture();
    env.index.write([grant]);
    let stopped = false;
    const interrupted = offlineIndex(env.profile, () => {
        if (readdirSync(env.profile).some(name => name.startsWith('offline-index.json.'))) {
            stopped = true;
            expect(existsSync(env.file)).toBe(false);
            throw Error('profile changed');
        }
    });
    expect(() => interrupted.write([{ ...grant, head: nonce() }])).toThrow();
    expect(stopped).toBe(true);
    expect(readdirSync(env.profile)).toEqual([]);
    expect(offlineIndex(env.profile, current).read()).toEqual([]);
    env.index.write([grant]);
    expect(env.index.read()).toEqual([grant]);
});

test('a stale profile cannot read or erase another session’s saved grants', () => {
    using env = fixture();
    env.index.write([grant]);
    const stale = offlineIndex(env.profile, () => { throw Error('profile changed'); });
    expect(() => stale.read()).toThrow();
    expect(() => stale.write([])).toThrow();
    expect(env.index.read()).toEqual([grant]);
});

test('both read and write enforce the record count and byte limits', () => {
    using env = fixture();
    const full = Array.from({ length: 8192 }, () => grant);
    env.index.write(full);
    expect(env.index.read()).toHaveLength(full.length);
    const overflow = [...full, grant];
    expect(() => env.index.write(overflow)).toThrow();
    expect(env.index.read()).toEqual([]);
    writeFileSync(env.file, JSON.stringify({ version: 1, grants: overflow }), { mode: 0o600 });
    expect(env.index.read()).toEqual([]);
    truncateSync(env.file, 16 * 1024 * 1024 + 1);
    expect(env.index.read()).toEqual([]);
    env.index.write([grant]);
    const oversized = { ...grant, name: '界'.repeat(6 * 1024 * 1024) };
    expect(() => env.index.write([oversized])).toThrow('storage-full');
    expect(offlineIndex(env.profile, current).read()).toEqual([]);
});

test('a damaged envelope or one malformed entry invalidates the complete cache', () => {
    using env = fixture();
    for (const contents of [
        '', '{"version":1', Buffer.from([0xff]), JSON.stringify([grant]),
        JSON.stringify({ version: 2, grants: [grant] }),
        JSON.stringify({ version: 1, grants: [grant, null] }),
        JSON.stringify({ version: 1, grants: [{ ...grant, node: 42 }] }),
        JSON.stringify({ version: 1, grants: [{ ...grant, another: grant }] })
    ]) {
        writeFileSync(env.file, contents, { mode: 0o600 });
        expect(env.index.read()).toEqual([]);
    }
    env.index.write([grant]);
    expect(env.index.read()).toEqual([grant]);
});

test.each(['symlink', 'hardlink', 'public', 'profile symlink', 'public profile'])(
    'an unsafe index path cannot be read or replaced (%s)', condition => {
        using env = fixture();
        env.index.write([grant]);
        let target = env.file;
        let index = env.index;
        if (condition === 'symlink' || condition === 'hardlink') {
            const linked = join(env.root, 'linked');
            mkdirSync(linked, { mode: 0o700 });
            const alias = join(linked, 'offline-index.json');
            if (condition === 'symlink') symlinkSync(env.file, alias);
            else linkSync(env.file, alias);
            index = offlineIndex(linked, current);
            target = alias;
        } else if (condition === 'profile symlink') {
            const linked = join(env.root, 'linked');
            symlinkSync(env.profile, linked);
            index = offlineIndex(linked, current);
        } else if (condition === 'public profile') chmodSync(env.profile, 0o755);
        else chmodSync(env.file, 0o644);
        const before = readFileSync(env.file);
        expect(() => index.read()).toThrow();
        expect(() => index.write([])).toThrow();
        expect(existsSync(target)).toBe(true);
        expect(readFileSync(env.file)).toEqual(before);
    });
