// Opt-in cross-runtime check. Run with a trusted old source tree and local
// Bun executables. All device identities and pairings are disposable.
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateIdentity, identity, nonce, verify } from '@keewebx/crypto';

const source = resolve(import.meta.dir, '..');

async function probe([tree, directory, action, secret]: string[]) {
    const { openProfile }: typeof import('../src/profile') = await import(join(tree, 'src/profile.ts'));
    const profile = await openProfile(directory, true, secret);
    if (action === 'pair') {
        const { publicKey: key } = await identity(await generateIdentity());
        await profile.save({ key, secret: nonce(), ownerKey: key, networkId: nonce(), roster: true }, () => true);
    }
    const peers = await profile.devices();
    assert.equal(peers.length, 1);
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const { local } = profile;
    await verify(local.publicKey, challenge, await local.sign(challenge));
    // Compare the device and its saved pairing without logging either.
    console.log(createHash('sha256').update(JSON.stringify([local.publicKey, peers])).digest('hex'));
}

function fingerprint(directory: string) {
    return readdirSync(directory).sort().map(name =>
        [name, createHash('sha256').update(readFileSync(join(directory, name))).digest('hex')]);
}

function matrix([oldTree, ...runtimes]: string[]) {
    assert(runtimes.length >= 2, 'Expected the legacy Headless directory, legacy Bun and at least one other Bun');
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'profile-upgrade-'));
    const secret = join(root, 'secret');
    const run = (runtime: string, tree: string, dir: string, action: string, encrypted: boolean) => {
        const child = Bun.spawnSync([runtime, '--no-install', import.meta.path, '--probe',
            tree, dir, action, ...(encrypted ? [secret] : [])], { stderr: 'inherit' });
        assert.equal(child.exitCode, 0, action + ' failed on ' + runtime);
        const output = child.stdout.toString().trim();
        assert.match(output, /^[0-9a-f]{64}$/);
        return output;
    };
    let checks = 0;
    function check(writer: string, tree: string, encrypted = false) {
        const original = join(root, 'profile-' + checks);
        const expected = run(writer, tree, original, 'pair', encrypted);
        const files = fingerprint(original);
        assert(files.some(([name]) => name === (tree === source ? 'identity.key' : 'device.v1')));
        const restored = original + '-restored';
        cpSync(original, restored, { recursive: true });
        for (const reader of runtimes) {
            for (const folder of [original, restored]) {
                assert.equal(run(reader, source, folder, 'restart', encrypted), expected);
                assert.deepEqual(fingerprint(folder), files);
                checks++;
            }
        }
    }
    try {
        writeFileSync(secret, nonce(), { mode: 0o400 });
        check(runtimes[0], realpathSync(oldTree));
        for (const runtime of runtimes) {
            check(runtime, source);
            check(runtime, source, true);
        }
        console.log('Passed %d restart and restore checks across %d runtimes', checks, runtimes.length);
    } finally { rmSync(root, { recursive: true, force: true }); }
}

const args = process.argv.slice(2);
if (args[0] === '--probe') await probe(args.slice(1));
else matrix(args);
