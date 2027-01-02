// Exact reviewed bytes, shared by the release staging tool and local builds.
// Only public data belongs here. A host with custom keys supplies its own catalog.
const { existsSync, readFileSync } = require('node:fs');
const { basename, resolve } = require('node:path');
const root = resolve(__dirname, '..');
const paths = [
    'extensions/languages/packs/de-DE.json',
    'extensions/languages/packs/es-ES.json',
    'extensions/languages/packs/fr-FR.json',
    'extensions/languages/packs/vi-VN.json',
    'extensions/languages/packs/zh-CN.json',
    'core/extension-sdk/examples/official-language.json',
    'extensions/themes/packs/blue.json',
    'extensions/themes/packs/brown.json',
    'extensions/themes/packs/contrast.json',
    'extensions/themes/packs/solarized.json',
    'extensions/themes/packs/terminal.json',
    'core/extension-sdk/examples/official-theme.json'
];

// Sources may move on while the app still references a published catalog.
// Pin only the changed packages in that snapshot until the next signed release.
/** @param {string} [snapshot] */
function releasePacks(snapshot) {
    return paths.map(file => {
        const pinned = snapshot && resolve(snapshot, 'packs', basename(file));
        const path = pinned && existsSync(pinned) ? pinned : resolve(root, file);
        const bytes = readFileSync(path);
        return { id: String(JSON.parse(bytes.toString()).id), path, bytes };
    });
}
module.exports = { releasePacks };
