import { check, type Identity } from '@keewebx/crypto';
import { publishRoster, receiveRoster, rosterMessage } from './roster-delivery';
import { deviceDirectory, storedRoster, storeRoster, type Device, type DeviceDirectory } from './store';

type Pinned = DeviceDirectory & { network: { ownerKey: string; networkId: string } };

// Multiple links can come up in the same turn. Serialize roster edits in this
// tab and use the store's compare-and-set when another tab wins the commit.
let next = Promise.resolve();
function serialized<T>(operation: () => Promise<T>) {
    const result = next.then(operation);
    next = result.then(() => {}, () => {});
    return result;
}

export function rosterSync(me: Identity, peer: Device, current: () => boolean,
    changed: (withdrawn: string[], removed: boolean) => void) {
    if (!peer.roster) return;
    async function read(): Promise<Pinned> {
        const directory = await deviceDirectory();
        const { network, devices } = directory;
        check(current() && network.phase === 'joined' && network.ownerKey &&
            network.networkId === peer.networkId && network.ownerKey === peer.ownerKey &&
            devices.some(d => d.key === peer.key && d.secret === peer.secret), 'stale membership');
        return { devices, network: { ...network, ownerKey: network.ownerKey } };
    }
    return {
        send: () => serialized(async () => {
            const directory = await read();
            const { network, devices } = directory;
            let snapshot = await storedRoster();
            if (network.role !== 'owner') {
                // Tickets travel only on the authenticated link from the
                // owner to their recipient. Gossip never forwards tickets.
                if (!snapshot || peer.key === network.ownerKey) return;
                check(snapshot.roster.networkId === network.networkId, 'stale roster');
                return JSON.stringify({ roster: snapshot.roster });
            }
            check(me.publicKey === network.ownerKey, 'owner required');
            if (snapshot?.roster.version !== network.revision) {
                const issued = await publishRoster(me, network.networkId, network.revision, devices, snapshot);
                snapshot = await storeRoster(directory, snapshot, issued, current) ? issued : await storedRoster();
            }
            check(current() && snapshot?.roster.version === network.revision, 'stale roster');
            return rosterMessage(snapshot, peer);
        }),
        receive: (message: string) => serialized(async () => {
            const directory = await read();
            check(directory.network.role === 'member', 'owner does not accept roster updates');
            const previous = await storedRoster();
            const result = await receiveRoster(directory.network, me.publicKey, peer, directory.devices,
                previous?.roster, message);
            if (!result) return;
            const snapshot = { roster: result.roster, tickets: [] };
            check(await storeRoster(directory, previous, snapshot, current, result), 'concurrent roster edit');
            const revoked = directory.devices.filter(old => !result.devices.some(d =>
                d.key === old.key && d.secret === old.secret));
            changed(revoked.map(device => device.key), result.removed);
        })
    };
}
