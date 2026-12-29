// Exact reviewed bytes, shared by the release staging tool and local builds.
// Only public data belongs here. A host with custom keys supplies its own catalog.
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const root = resolve(__dirname, '..');
const paths = [
    'extensions/languages/packs/de-DE.json',
    'extensions/languages/packs/es-ES.json',
    'extensions/languages/packs/fr-FR.json',
    'core/extension-sdk/examples/official-language.json',
    'extensions/themes/packs/blue.json',
    'extensions/themes/packs/brown.json',
    'extensions/themes/packs/contrast.json',
    'extensions/themes/packs/solarized.json',
    'extensions/themes/packs/terminal.json',
    'core/extension-sdk/examples/official-theme.json'
];

function releasePacks() {
    return paths.map(file => {
        const path = resolve(root, file);
        const bytes = readFileSync(path);
        return { id: String(JSON.parse(bytes.toString()).id), path, bytes };
    });
}
module.exports = { releasePacks };
