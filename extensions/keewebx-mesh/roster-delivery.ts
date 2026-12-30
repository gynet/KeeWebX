import { receiveRoster as applyRoster, type DeviceRoster } from '@keewebx/mesh';
import { sameLink } from './device-groups';
import { deviceNames, memberAlias } from './member-state';
import type { Device } from './store';

export { publishRoster, rosterMessage, type PublishedRoster } from '@keewebx/mesh';

// Only this browser knows local aliases and the last confirmed heartbeat.
// Neither can follow an old admission to a new pairing with the same key.
export async function receiveRoster(pin: Pick<DeviceRoster, 'networkId' | 'ownerKey'>, localKey: string,
    from: Device, list: Device[], previous: DeviceRoster | undefined, message: string) {
    const result = await applyRoster(pin, localKey, from, list, previous, message);
    if (!result) return;
    const devices = result.devices.map((peer): Device => {
        const known = list.find(device => sameLink(device, peer));
        if (known && peer.key === pin.ownerKey) return known;
        const names = deviceNames(known ? memberAlias(known) : '', peer.proposedName);
        return { ...peer, ...names, ...(known?.lastSeen !== undefined && { lastSeen: known.lastSeen }),
            ...(known?.lastConnection && { lastConnection: known.lastConnection }) };
    });
    return { ...result, devices };
}
