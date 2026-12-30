import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createPrivateKey } from 'node:crypto';
import {
    chmodSync, copyFileSync, linkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
    rmSync, statSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce, verify } from '@keewebx/crypto';
import { me } from '../../../shared/p2p/tests/link';
import { openProfile } from '../src/profile';

let root: string, directory: string, key: string, manifest: string, secret: string;
beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'identity-'));
    directory = join(root, 'profile');
    key = join(directory, 'identity.key');
    manifest = join(directory, 'identity.json');
    secret = join(root, 'secret');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('a fresh profile uses private PKCS#8 and JSON files, and proves the same identity after a move', async () => {
    const first = await openProfile(directory, true);
    const origin = first.local.publicKey;
    const peer = { key: (await me()).publicKey, secret: nonce() };
    await first.save(peer, () => true);
    const names = readdirSync(directory);
    expect(names).toHaveLength(3);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    for (const name of names) expect(statSync(join(directory, name)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(manifest, 'utf8'))).toEqual({
        version: 2, publicKey: origin, algorithm: 'ECDSA-P256', encrypted: false
    });
    const privateKey = createPrivateKey({ key: readFileSync(key), type: 'pkcs8', format: 'der' });
    expect(privateKey.asymmetricKeyType).toBe('ec');
    const moved = join(root, 'moved');
    renameSync(directory, moved);
    expect(first.ensureCurrent).toThrow();
    const next = await openProfile(moved, true);
    expect(next.local.publicKey).toBe(origin);
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    await verify(origin, challenge, await next.local.sign(challenge));
    expect(await next.devices()).toEqual([peer]);
});

test.each(['identity.key', 'identity.json'])('never recreates an incomplete profile missing %s', async name => {
    const first = await openProfile(directory, true);
    unlinkSync(join(directory, name));
    expect(first.ensureCurrent).toThrow();
    await expect(openProfile(directory, true)).rejects.toThrow();
    expect(readdirSync(directory)).toHaveLength(1);
});

test('a mismatched but valid private key cannot claim the recorded public identity', async () => {
    await openProfile(directory, true);
    const other = join(root, 'other');
    await openProfile(other, true);
    copyFileSync(join(other, 'identity.key'), key);
    await expect(openProfile(directory, true)).rejects.toThrow();
});

test.each(['ambiguous', 'hardlink', 'symlink', 'public', 'corrupt', 'replaced', 'unknown format'])(
    'reject an unsafe or incompatible identity (%s)', async problem => {
        const live = await openProfile(directory, true);
        const other = join(root, 'other');
        switch (problem) {
            case 'ambiguous': writeFileSync(join(directory, 'device.v1'), 'invalid', { mode: 0o600 }); break;
            case 'hardlink': linkSync(key, other); break;
            case 'symlink': renameSync(key, other); symlinkSync(other, key); break;
            case 'public': chmodSync(key, 0o644); break;
            case 'corrupt': writeFileSync(key, 'invalid'); break;
            case 'replaced': renameSync(manifest, other); writeFileSync(manifest, '{}', { mode: 0o600 }); break;
            case 'unknown format': {
                const data = JSON.parse(readFileSync(manifest, 'utf8'));
                writeFileSync(manifest, JSON.stringify({ ...data, version: 999 }));
            }
        }
        expect(live.ensureCurrent).toThrow();
        await expect(openProfile(directory, true)).rejects.toThrow();
    }
);

test('a failed legacy read never creates a second identity', async () => {
    const path = join(root, 'device.v1');
    writeFileSync(path, 'invalid', { mode: 0o600 });
    await expect(openProfile(root, true)).rejects.toThrow();
    expect(readdirSync(root)).toEqual(['device.v1']);
    expect(readFileSync(path, 'utf8')).toBe('invalid');
});

test('a profile with only pairing records cannot become a new device', async () => {
    const first = await openProfile(directory, true);
    await first.save({ key: (await me()).publicKey, secret: nonce() }, () => true);
    unlinkSync(key);
    unlinkSync(manifest);
    const peers = readdirSync(directory);
    expect(peers).toHaveLength(1);
    await expect(openProfile(directory, true)).rejects.toThrow();
    expect(readdirSync(directory)).toEqual(peers);
});

test('simultaneous first starts cannot overwrite the winning identity', async () => {
    const attempts = await Promise.allSettled([openProfile(directory, true), openProfile(directory, true)]);
    const winners = attempts.filter(result => result.status === 'fulfilled');
    expect(winners.length).toBeGreaterThan(0);
    const profile = await openProfile(directory);
    for (const result of winners) expect(result.value.local.publicKey).toBe(profile.local.publicKey);
    expect(readdirSync(directory).sort()).toEqual(['identity.json', 'identity.key']);
});

test('a protected PKCS#8 file requires the original external secret across restarts', async () => {
    const value = nonce();
    writeFileSync(secret, value + '\n', { mode: 0o400 });
    const first = await openProfile(directory, true, secret);
    const original = readFileSync(key);
    expect(() => createPrivateKey({ key: original, type: 'pkcs8', format: 'der' })).toThrow();
    expect(JSON.parse(readFileSync(manifest, 'utf8')).encrypted).toBe(true);
    await expect(openProfile(directory, true)).rejects.toThrow();
    chmodSync(secret, 0o600);
    writeFileSync(secret, nonce());
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
    writeFileSync(secret, value);
    const restored = await openProfile(directory, true, secret);
    expect(restored.local.publicKey).toBe(first.local.publicKey);
    expect(readFileSync(key).equals(original)).toBe(true);
    const plaintext = createPrivateKey({ key: original, type: 'pkcs8', format: 'der', passphrase: value })
        .export({ type: 'pkcs8', format: 'der' });
    writeFileSync(key, plaintext);
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
});

test('identity secrets must use a private file without symlink aliases', async () => {
    writeFileSync(secret, nonce(), { mode: 0o600 });
    const alias = join(root, 'alias');
    symlinkSync(root, alias);
    await expect(openProfile(directory, true, join(alias, 'secret'))).rejects.toThrow();
    chmodSync(secret, 0o700);
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
    expect(readdirSync(directory)).toEqual([]);
});

test('a missing, weak or public secret never falls back to an unprotected identity', async () => {
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
    writeFileSync(secret, 'bad', { mode: 0o600 });
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
    writeFileSync(secret, nonce());
    chmodSync(secret, 0o644);
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
    expect(readdirSync(directory)).toHaveLength(0);
    const plain = await openProfile(directory, true);
    chmodSync(secret, 0o600);
    await expect(openProfile(directory, true, secret)).rejects.toThrow();
    expect((await openProfile(directory)).local.publicKey).toBe(plain.local.publicKey);
});
