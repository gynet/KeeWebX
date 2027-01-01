import { check, type Identity } from '@keewebx/crypto';
import { newerClientProfile, rosterClient, sameClientBinding, sameClientDetails, signClientProfile,
    verifyClientProfile, verifyDeviceRoster, type ClientDetails, type DeviceRoster } from '@keewebx/mesh';
import { normalizeDeviceVersion } from '@keewebx/p2p/session';
import { RuntimeInfo } from 'const/runtime-info';
import { sameLink } from './device-groups';
import { selfName } from './device-name';
import { commitLocalProfile, readLocalProfile, recordDeviceActivity, type Device } from './store';

type Pin = Pick<DeviceRoster, 'networkId' | 'ownerKey'>;

function browserDetails(): ClientDetails {
    const standalone = globalThis.matchMedia?.('(display-mode: standalone)').matches ||
        (globalThis.navigator as Navigator & { standalone?: boolean })?.standalone === true;
    return { clientType: standalone ? 'pwa' : 'web', name: selfName(),
        version: normalizeDeviceVersion(RuntimeInfo.version) ?? null, capabilities: [], vapidPublicKey: null };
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
    let changed = false;
    await recordDeviceActivity(devices => {
        const device = devices.find(d => d.roster && sameLink(d, peer));
        if (!current() || !device || !newerClientProfile(device.reportedProfile, profile)) return false;
        device.reportedProfile = profile;
        changed = true;
        return true;
    });
    return changed;
}
