// Only the release build stages a reviewed snapshot. Signing stays offline.
import { releasePacks } from './official-release-packs.cjs';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyOfficialCatalog, verifyOfficialPack } from '../core/extension-sdk/dist/index.js';

const version = JSON.parse(readFileSync('core/ui/package.json', 'utf8')).version;
const snapshot = join('docs/releases', 'v' + version);
const roots = JSON.parse(readFileSync(join(snapshot, 'trusted-keys.json'), 'utf8'));
const envelope = readFileSync(join(snapshot, 'catalog.json'), 'utf8');
const catalog = await verifyOfficialCatalog(envelope, new Map(Object.entries(roots)));
const reviewed = releasePacks(snapshot);
const packs = new Map(reviewed.map(({ id, bytes }) => [id, bytes]));
assert.equal(packs.size, reviewed.length, 'Duplicate pack ID');
assert.deepEqual(catalog.entries.map(item => item.id).sort(), [...packs.keys()].sort());
const destination = process.argv[2];
assert(destination, 'Expected an empty staging path');
mkdirSync(destination);
mkdirSync(join(destination, 'packages'));
for (const entry of catalog.entries) {
    const bytes = packs.get(entry.id);
    await verifyOfficialPack(bytes, entry, catalog, version);
    writeFileSync(join(destination, 'packages', entry.sha256 + '.kwx.json'), bytes);
}
writeFileSync(join(destination, 'catalog.json'), envelope);
console.log(JSON.stringify(roots));
