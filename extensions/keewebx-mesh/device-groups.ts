import type { Device } from './store';

// Names and presence can change on the same binding. Rejoining cannot
// carry a previous member's offers or confirmations across admissions.
type Binding = Pick<Device, 'key' | 'secret' | 'admission' | 'networkId' | 'ownerKey'>;
export function sameLink(a: Binding, b: Binding) {
    return a.key === b.key && a.secret === b.secret && a.admission === b.admission &&
        a.networkId === b.networkId && a.ownerKey === b.ownerKey;
}

// Legacy rows predate network identities. A missing membership beside a
// modern directory must never silently grant peer-to-peer removal rights.
export function legacyPeer(peer: Device) {
    return peer.networkId === undefined && peer.ownerKey === undefined &&
        peer.admission === undefined && peer.roster === undefined;
}

// A standalone backup predates Mesh membership. A partial or stale
// membership record must never be reclassified as an independent link.
export function isLocalBackup(device: Device) {
    return device.kind === 'headless' && legacyPeer(device);
}

export function isRosterMember(device: Device) {
    return device.roster === true && !!device.networkId && !!device.ownerKey;
}

export function groupDevices(list: readonly Device[]) {
    const members: Device[] = [], backups: Device[] = [], linked: Device[] = [];
    for (const device of list) {
        if (isRosterMember(device)) members.push(device);
        else if (isLocalBackup(device)) backups.push(device);
        else linked.push(device);
    }
    return { members, backups, linked };
}

// Only proven standalone backups are outside the membership checks. An
// incomplete, unrecognized link must still block an ownership transfer.
export function networkDevices(list: readonly Device[]) {
    return list.filter(device => !isLocalBackup(device));
}
