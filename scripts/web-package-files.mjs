import assert from 'node:assert/strict';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// The release archives are public. Reject unreviewed build output before
// copying anything into staging, even when packaging a reused workspace.
const files = new Set([
    'LICENSE', 'THIRD-PARTY-LICENSES.md', 'browserconfig.xml',
    'index.html', 'next.html', 'classic.html', 'classic/index.html',
    'manifest.json', 'manifest-new.json', 'service-worker.js',
    'css/next.css', 'js/next.js', 'js/next.js.LICENSE.txt', 'js/mesh-qr.js',
    'connect.html', 'connect-port/relay.html', 'connect-port/relay.js',
    'connect-port/worker.js', 'connect-port/keewebx-connect.user.js',
    'official-packs/catalog.json'
]);
const directories = new Set(['classic', 'css', 'js', 'icons', 'connect-port', 'official-packs', 'official-packs/packages']);

export function checkWebPackageFiles(root) {
    assert(lstatSync(root).isDirectory(), 'Expected a regular build directory');
    function check(dir, prefix) {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = prefix + entry.name;
            if (entry.isDirectory() && directories.has(path)) {
                check(join(dir, entry.name), path + '/');
                continue;
            }
            assert(entry.isFile() && (files.has(path) ||
                /^icons\/[a-z0-9-]+\.(png|svg)$/.test(path) ||
                /^official-packs\/packages\/[0-9a-f]{64}\.kwx\.json$/.test(path)),
            'Unexpected file or link in web package: ' + path);
        }
    }
    check(root, '');
}
