import { deserialize } from 'bun:jsc';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { check, identity, verify } from '@keewebx/crypto';
import type { ProfileFiles } from './files';

const curve = { name: 'ECDSA', namedCurve: 'P-256' };
const format = 'ECDSA-P256';
const invalid = 'invalid device identity';

// A mounted secret is optional. Never put the passphrase in node settings,
// command arguments, the profile, or diagnostics.
function readSecret(file: string) {
    check(realpathSync(dirname(file)) === dirname(file), 'invalid identity secret path');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = fstatSync(fd);
        const mode = info.mode & 0o7777;
        check(info.isFile() && info.nlink === 1 && info.size >= 64 && info.size <= 66 &&
            (info.uid === process.geteuid?.() || info.uid === 0) &&
            (mode === 0o400 || mode === 0o600), 'invalid identity secret');
        const bytes = readFileSync(fd);
        try {
            const hex = bytes.subarray(0, 64);
            check(bytes.length === info.size && (bytes.length === 64 || bytes.at(-1) === 10) &&
                (bytes.length !== 66 || bytes[64] === 13) && hex.every(c =>
                    (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)), 'invalid identity secret');
            return Buffer.from(hex);
        } finally { bytes.fill(0); }
    } finally { closeSync(fd); }
}

// Only new profiles use a standard PKCS#8 file. Key generation and export
// finish here. The live signing key is always imported as non-extractable.
async function initialize(files: ProfileFiles, secret?: Buffer) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const verifier = await crypto.subtle.importKey('spki', spki, curve, true, ['verify']);
    const raw = await crypto.subtle.exportKey('raw', verifier);
    const metadata = Buffer.from(JSON.stringify({
        version: 2, algorithm: format, publicKey: Buffer.from(raw).toString('hex'), encrypted: !!secret
    }) + '\n');
    const key = privateKey.export({
        type: 'pkcs8', format: 'der', ...(secret && { cipher: 'aes-256-cbc', passphrase: secret })
    });
    try { files.create(metadata, key); }
    finally { key.fill(0); }
}

function decryptKey(key: Buffer, passphrase: Buffer) {
    const options = { key, type: 'pkcs8', format: 'der' } as const;
    // A PKCS#8 reader can silently ignore a passphrase for an unencrypted key.
    // Never accept a plaintext restore of a protected identity.
    try { createPrivateKey(options); }
    catch {
        return createPrivateKey({ ...options, passphrase }).export({ type: 'pkcs8', format: 'der' });
    }
    throw Error(invalid);
}

async function importKeys(metadata: Buffer, key: Buffer, secret?: Buffer): Promise<CryptoKeyPair> {
    const data = JSON.parse(metadata.toString('utf8'));
    check(data?.version === 2 && data.algorithm === format && typeof data.publicKey === 'string' &&
        /^04[0-9a-f]{128}$/.test(data.publicKey) && data.encrypted === !!secret, invalid);
    const publicKey = await crypto.subtle.importKey('raw', Buffer.from(data.publicKey, 'hex'), curve, true, ['verify']);
    const der = secret ? decryptKey(key, secret) : key;
    try {
        check(der.buffer instanceof ArrayBuffer, invalid);
        const bytes = new Uint8Array(der.buffer, der.byteOffset, der.byteLength);
        const privateKey = await crypto.subtle.importKey('pkcs8', bytes, curve, false, ['sign']);
        return { publicKey, privateKey };
    } finally { der.fill(0); }
}

export async function loadIdentity(files: ProfileFiles, create: boolean, secretFile?: string) {
    const secret = secretFile ? readSecret(secretFile) : undefined;
    let record: ReturnType<ProfileFiles['open']>;
    try {
        record = files.open();
        if (!record && create) {
            await initialize(files, secret);
            record = files.open();
        }
        check(record, 'profile unavailable');
        // Existing non-extractable keys stay in their original file. No
        // re-export, rewriting of legacy profiles, or fallback to a new key.
        check(record.version === 2 || !secret, 'legacy profile cannot use an identity secret');
        const keys: CryptoKeyPair = record.version === 1
            ? deserialize(record.key) : await importKeys(record.metadata, record.key, secret);
        const local = await identity(keys);
        // Bind both halves of a restored profile before accepting any peers.
        const challenge = crypto.getRandomValues(new Uint8Array(32));
        await verify(local.publicKey, challenge, await local.sign(challenge));
        record.ensureCurrent();
        return { local, version: record.version, ensureCurrent: record.ensureCurrent };
    } finally {
        record?.key.fill(0);
        secret?.fill(0);
    }
}
