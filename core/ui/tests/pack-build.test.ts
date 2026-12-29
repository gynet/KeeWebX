import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';

function config(value: string) {
    return spawnSync('node', ['-e', "require('./webpack.config.js')"], {
        cwd: new URL('../', import.meta.url), encoding: 'utf8',
        env: { ...process.env, KEEWEBX_THEME_DIRECTORY_KEYS: '', KEEWEBX_OFFICIAL_PACK_KEYS: JSON.stringify({ test: value }) }
    });
}

test('only complete P-256 public roots can enter the browser bundle with the optional directory unset', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const root = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    expect(config(root).status).toBe(0);
    const secret = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
    const other = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey;
    for (const value of [secret, root + 'AAAA', other.export({ type: 'spki', format: 'der' }).toString('base64url')]) {
        const result = config(value);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('must contain public P-256 keys');
        expect(result.stderr).not.toContain(secret);
    }
}, 30000);
