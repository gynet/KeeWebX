import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, hash, identity, nonce, type Identity } from '@keewebx/crypto';
import { publishRoster, type RosterPeer } from '@keewebx/mesh';
import { saveCatalogCopy } from '../src/catalog-backup';
import { openProfile } from '../src/profile';
import { initStore, openStore, type HeadlessStore } from '../src/store';

/** Isolated local owner pairing, signed roster and disposable SQLite backup. */
export async function createConnectFixture(bytes: ArrayBuffer, issuer?: Identity, networkId = nonce()) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-connect-'));
    const profileDir = join(root, 'profile');
    const directory = join(root, 'store');
    let store: HeadlessStore | undefined;
    function close() {
        try { store?.close(); }
        finally { rmSync(root, { recursive: true, force: true }); }
    }
    try {
        issuer ??= await identity(await generateIdentity());
        const profile = await openProfile(profileDir, true);
        const { local } = profile;
        const key = issuer.publicKey;
        const pin = { networkId, ownerKey: key, roster: true, secret: nonce() } as const;
        await profile.save({ ...pin, key }, () => true);
        const [{ peer, current, remove }] = await profile.pairedDevices();
        const owner: RosterPeer = peer;
        const node: RosterPeer = { ...pin, key: local.publicKey, admission: nonce(), kind: 'headless' };
        const { roster } = await publishRoster(issuer, networkId, 1, [node]);
        initStore(directory);
        store = openStore(directory);
        const target = { networkId, sourceId: nonce(), head: await hash(bytes) };
        await saveCatalogCopy(store, local, owner, { id: target.sourceId, name: 'Demo' }, bytes, current);
        return { store, local, owner, issuer, roster, target, node, current,
            close, [Symbol.dispose]: close, unpair: remove, directory, profileDir };
    } catch (error) {
        close();
        throw error;
    }
}
