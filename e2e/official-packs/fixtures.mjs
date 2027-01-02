// One test-only root, multiple catalog versions, one unchanged app build.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const stage = resolve(process.argv[2]);
mkdirSync(stage, { mode: 0o700 });
const key = join(stage, 'test-only.pem');
const cli = resolve('core/extension-sdk/dist/cli.js');
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
writeFileSync(key, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
try {
    let keys;
    for (const sequence of [1, 2, 3]) {
        const packs = ['language', 'theme'].map(kind => {
            const sample = JSON.parse(readFileSync('core/extension-sdk/examples/official-' + kind + '.json', 'utf8'));
            // The rollback test starts on 1.0.0 even when the sample translation is updated.
            if (kind === 'language') sample.version = '1.0.0';
            if (sequence >= 2) {
                sample.version = '1.1.0';
                if (kind === 'language') {
                    sample.data.messages['Try the demo'] = 'Prova la demo';
                    sample.notes = 'Adds Italian text for the demo button.';
                } else {
                    sample.data.version = sample.version;
                    sample.data.contributes[0].light.accent = '#075d72';
                    sample.notes = 'A deeper ocean blue for buttons and links in light mode.';
                }
            }
            if (sequence === 3) {
                sample.minHostVersion = '99.0.0';
                sample.version = '2.0.0';
                if (kind === 'theme') Object.assign(sample.data, { minHostVersion: sample.minHostVersion, version: sample.version });
            }
            const file = join(stage, sequence + '-' + kind + '.json');
            writeFileSync(file, JSON.stringify(sample));
            return file;
        });
        packs.push('extensions/languages/packs/zh-CN.json', 'extensions/languages/packs/vi-VN.json');
        keys = execFileSync(process.execPath, [cli, 'sign-official', key, join(stage, String(sequence)), String(sequence), ...packs],
            { encoding: 'utf8' }).trim();
        JSON.parse(keys);
    }
    process.stdout.write(keys);
} finally {
    unlinkSync(key);
}
