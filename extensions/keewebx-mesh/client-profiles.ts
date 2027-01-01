import { check, type Identity } from '@keewebx/crypto';
import { authorizeProfileRelay, profileDelta, readProfileDelta, rosterClient, sameClientBinding, sameClientDetails, signClientProfile,
    verifyClientProfile, verifyDeviceRoster, type ClientDetails, type RelayedProfile, type DeviceRoster, type ProfileCursor } from '@keewebx/mesh';
import { normalizeDeviceVersion } from '@keewebx/p2p/session';
import { RuntimeInfo } from 'const/runtime-info';
import { isRosterMember } from './device-groups';
import { clientName } from './device-name';
import { commitLocalProfile, readLocalProfile, commitPeerProfiles, type Device } from './store';

type Pin = Pick<DeviceRoster, 'networkId' | 'ownerKey'>;

function browserDetails(): ClientDetails {
    const standalone = globalThis.matchMedia?.('(display-mode: standalone)').matches ||
        (globalThis.navigator as Navigator & { standalone?: boolean })?.standalone === true;
    const push = globalThis.isSecureContext && 'PushManager' in globalThis && 'serviceWorker' in navigator &&
        'Notification' in globalThis;
    return { clientType: standalone ? 'pwa' : 'web', name: clientName(),
        version: normalizeDeviceVersion(RuntimeInfo.version) ?? null, capabilities: push ? ['push.receive.v1'] : [], vapidPublicKey: null };
}

// Reuse the same signed bytes across sessions. Re-signing every cursor would
// defeat duplicate suppression in the catalog even for identical content.
export async function localProfile(me: Identity, pin: Pin, roster: DeviceRoster, current: () => boolean) {
    const binding = rosterClient(await verifyDeviceRoster(roster, pin), me.publicKey);
    const details = browserDetails();
    const previous = await readLocalProfile();
    const prior = previous && sameClientBinding(previous, binding) ?
        await verifyClientProfile(previous, binding) : undefined;
    check(current(), 'stale client session');
    if (prior && sameClientDetails(prior, details)) return prior;
    const next = await signClientProfile(me, binding, (prior?.revision ?? 0) + 1, details);
    if (await commitLocalProfile(previous, next, roster.signature, current) && current()) return next;
}

// The authenticated peer may describe only itself. Never overwrite aliases,
// device roles, membership, vault permissions or connection state.
export async function recordPeerProfile(peer: Device, pin: Pin, roster: DeviceRoster, input: unknown,
    current: () => boolean) {
    const binding = rosterClient(await verifyDeviceRoster(roster, pin), peer.key);
    check(binding.admission === (peer.admission ?? null) &&
        (binding.role === 'headless') === (peer.kind === 'headless'), 'stale client binding');
    const profile = await verifyClientProfile(input, binding);
    return commitPeerProfiles(peer, roster.signature, [profile], current);
}

function matches(roster: DeviceRoster, device: Device) {
    if (!isRosterMember(device) || device.networkId !== roster.networkId || device.ownerKey !== roster.ownerKey) return false;
    if (device.key === roster.ownerKey) return !device.admission && device.kind !== 'headless';
    return roster.members.some(m => m.key === device.key && m.admission === device.admission &&
        (m.kind === 'headless') === (device.kind === 'headless'));
}

export async function browserDelta(me: Identity, pin: Pin, roster: DeviceRoster, peer: Device, devices: Device[],
    current: () => boolean, remote?: ProfileCursor) {
    const verified = await verifyDeviceRoster(roster, pin);
    check(matches(verified, peer), 'stale profile destination');
    const local = await localProfile(me, pin, verified, current);
    if (!local || !current()) return;
    const profiles = new Map<string, RelayedProfile | undefined>();
    for (const row of devices) {
        if (!matches(verified, row)) continue;
        const proof = row.profileRelay;
        profiles.set(row.key, proof?.roster === verified.signature && row.reportedProfile ?
            { profile: row.reportedProfile, proof: proof.signature } : undefined);
    }
    profiles.set(me.publicKey, await authorizeProfileRelay(me, verified, local));
    return profileDelta(verified, me.publicKey, peer.key, profiles, remote);
}

export async function receiveBrowserDelta(me: Identity, pin: Pin, roster: DeviceRoster, peer: Device,
    input: unknown, current: () => boolean) {
    const verified = await verifyDeviceRoster(roster, pin);
    check(matches(verified, peer), 'stale profile source');
    const { cursor, updates } = await readProfileDelta(verified, me.publicKey, peer.key, input);
    const proofs = new Map(updates.map(row => [row.profile.clientKey, row.proof]));
    const changed = await commitPeerProfiles(peer, roster.signature, updates.map(row => row.profile), current, proofs);
    return { cursor, changed };
}
