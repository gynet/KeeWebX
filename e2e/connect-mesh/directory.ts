import { Storage } from '../../core/vault/src/storage';
import { createDeviceNetwork, deviceDirectory, deviceIdentity } from '../../extensions/keewebx-mesh/store';
import type { ConnectDirectory } from '../../shared/mesh/src/connect';

// Real Mesh profile in the disposable provider origin. Only the owner persists
// across lab requests. A Connect admission must never become a sync device.
export async function openOwnerDirectory() {
    if (location.protocol !== 'https:' || location.hostname !== 'provider.keewebx.test' || window.top !== window) {
        throw Error('Lab provider required');
    }
    let current = true;
    window.addEventListener('pagehide', () => { current = false; }, { once: true });
    if (!Storage.cache.io) Storage.cache.init();
    const owner = await deviceIdentity();
    if ((await deviceDirectory()).network.phase === 'detached') {
        await createDeviceNetwork(() => current);
    }
    const { network, devices } = await deviceDirectory();
    if (!current || network.phase !== 'joined' || network.role !== 'owner' || network.ownerKey !== owner.publicKey ||
        devices.length !== 0) throw Error('Expected an isolated owner profile');

    // This harness has one owner tab and no profile mutation controls. Provide
    // only its public snapshot and invalidate it when the owner leaves.
    const snapshot: ConnectDirectory = Object.freeze({ network: Object.freeze(network), devices: Object.freeze([]) });
    return {
        identity: owner,
        directory(): ConnectDirectory {
            if (!current) throw Error('Provider closed');
            return snapshot;
        }
    };
}
