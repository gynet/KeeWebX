import { deserialize, serialize } from 'bun:jsc';
import { readdirSync } from 'node:fs';
import { check, hash, isDigest, type Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { ProfileFiles } from './files';
import { loadIdentity } from './profile-identity';

// A networked node pairs directly with one owner. Other browsers are
// introduced in memory, never recovered as independent local pairings.
function validMembership(peer: Pair) {
    if (peer.ownerKey === undefined && peer.roster === undefined) {
        return peer.networkId === undefined || isDigest(peer.networkId);
    }
    return isDigest(peer.networkId) && peer.roster === true && peer.ownerKey === peer.key &&
        /^04[0-9a-f]{128}$/.test(peer.key);
}

const peerId = (key: string) => hash(new TextEncoder().encode(key).buffer);

export async function openProfile(directory: string, create = false, secretFile?: string) {
    const files = new ProfileFiles(directory, create);
    const { local, version, ensureCurrent } = await loadIdentity(files, create, secretFile);
    return new DeviceProfile(files, local, version, ensureCurrent);
}

class DeviceProfile {
    constructor(private readonly files: ProfileFiles, readonly local: Identity,
        private readonly version: 1 | 2, readonly ensureCurrent: () => void) {}

    async pairedDevices() {
        const { files, local, version, ensureCurrent } = this;
        ensureCurrent();
        const devices: { peer: Pair; current(): void; remove(): void }[] = [];
        for (const file of readdirSync(files.root).sort()) {
            if (!file.endsWith('.peer')) continue;
            const id = file.slice(0, -5);
            const { bytes, current, remove } = files.read(id, ensureCurrent);
            const value = version === 1 ? deserialize(bytes) : JSON.parse(bytes.toString('utf8'));
            const peer: Pair = value?.peer;
            check(value?.version === version && value.owner === local.publicKey &&
                typeof peer?.key === 'string' && isDigest(peer.secret) &&
                validMembership(peer) && await peerId(peer.key) === id,
                'unexpected device record');
            current();
            devices.push({ peer, current, remove });
        }
        check(devices.length <= 1 || devices.every(({ peer }) => !peer.roster), 'multiple device owners');
        ensureCurrent();
        return devices;
    }

    async save(peer: Pair, current: () => boolean) {
        const { files, local, version, ensureCurrent } = this;
        check(validMembership(peer) && peer.key !== local.publicKey, 'invalid device network');
        const id = await peerId(peer.key);
        const value = { version, owner: local.publicKey, peer };
        const bytes = version === 1 ? serialize(value, { binaryType: 'nodebuffer' }) : Buffer.from(JSON.stringify(value) + '\n');
        if (peer.roster) {
            // The listener holds the profile lock. Keep the final empty
            // directory check and owner installation in one synchronous turn.
            ensureCurrent();
            check(!readdirSync(files.root).some(file => file.endsWith('.peer')), 'multiple device owners');
        } else {
            check((await this.pairedDevices()).every(device => !device.peer.roster), 'multiple device owners');
        }
        check(current(), 'pairing stopped');
        files.add(id, bytes, ensureCurrent);
    }

    async devices() {
        return (await this.pairedDevices()).map(device => device.peer);
    }
}
