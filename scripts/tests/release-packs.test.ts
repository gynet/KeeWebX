import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { releasePacks } from '../official-release-packs.cjs';

test('the Web build preserves the exact bytes referenced by the current signed catalog', () => {
    const root = resolve(import.meta.dir, '../..');
    const { version } = JSON.parse(readFileSync(join(root, 'core/ui/package.json'), 'utf8'));
    const snapshot = join(root, 'docs/releases/v' + version);
    const { payload } = JSON.parse(readFileSync(join(snapshot, 'catalog.json'), 'utf8'));
    // The release staging gate verifies the signature and expiry separately.
    const { entries } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const packs = releasePacks(snapshot);
    expect(packs.length).toBe(entries.length);
    for (const { id, bytes } of packs) {
        expect(entries).toContainEqual(expect.objectContaining({
            id, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')
        }));
    }
});
