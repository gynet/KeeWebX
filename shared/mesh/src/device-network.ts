import { check, isDigest } from '@keewebx/crypto';
import { validKey } from './validation';

/** Membership outlives the last connection and the last open vault. Its
 * revision also survives leaving, so an old tab cannot complete a stale join. */
interface Revision { readonly revision: number }
interface Detached extends Revision {
    readonly phase: 'detached';
    readonly networkId?: undefined;
    readonly ownerKey?: undefined;
    readonly role?: undefined;
}
interface Attached extends Revision {
    readonly phase: 'joined' | 'leaving';
    readonly networkId: string;
    readonly ownerKey?: string;
    readonly role: 'owner' | 'member' | 'legacy';
}
export type DeviceNetwork = Detached | Attached;

export function readDeviceNetwork(value: unknown): DeviceNetwork {
    if (value === undefined) return { phase: 'detached', revision: 0 };
    check(value && typeof value === 'object', 'invalid membership');
    const { phase, revision, networkId, ownerKey, role } = value as DeviceNetwork;
    check(Number.isSafeInteger(revision) && revision >= 0, 'invalid membership');
    if (phase === 'detached' && networkId === undefined && role === undefined && ownerKey === undefined) {
        return { phase, revision };
    }
    check((phase === 'joined' || phase === 'leaving') && isDigest(networkId), 'invalid membership');
    if (role === 'legacy' && ownerKey === undefined) return { phase, revision, networkId, role };
    check((role === 'owner' || role === 'member') && ownerKey && validKey(ownerKey), 'invalid owner');
    return { phase, revision, networkId, ownerKey, role };
}

export function assertNetworkCurrent(observed: DeviceNetwork, stored: DeviceNetwork) {
    check(observed.phase === stored.phase && observed.revision === stored.revision &&
        observed.networkId === stored.networkId && observed.ownerKey === stored.ownerKey &&
        observed.role === stored.role, 'membership changed');
}

function advance(network: DeviceNetwork) {
    check(network.revision < Number.MAX_SAFE_INTEGER, 'invalid revision');
    return network.revision + 1;
}

export function joinDeviceNetwork(network: DeviceNetwork, id: string, ownerKey?: string,
    role: Attached['role'] = 'legacy'): DeviceNetwork {
    check(network.phase !== 'leaving', 'exit pending');
    check(isDigest(id), 'invalid network');
    if (network.phase === 'joined') {
        check(network.networkId === id && network.ownerKey === ownerKey && network.role === role, 'different-network');
        return network;
    }
    return readDeviceNetwork({ phase: 'joined', revision: advance(network), networkId: id, ownerKey, role });
}

// A legacy pairing has no shared roster to take over. Start a distinct
// network while retaining the revision fence against older tabs.
export function createNetworkFromLegacy(network: DeviceNetwork, id: string, ownerKey: string): DeviceNetwork {
    check(network.phase === 'joined' && network.role === 'legacy' && network.ownerKey === undefined &&
        network.networkId !== id, 'legacy pairing required');
    return readDeviceNetwork({ phase: 'joined', role: 'owner', ownerKey, networkId: id, revision: advance(network) });
}

/** Only the pinned owner can change the authoritative list. Other devices
 * store a separately verified snapshot and never issue a revision. */
export function changeMembers(network: DeviceNetwork, actor: string): DeviceNetwork {
    check(network.phase === 'joined' && network.role === 'owner' && network.ownerKey === actor, 'owner required');
    return { ...network, revision: advance(network) };
}

export function beginNetworkExit(network: DeviceNetwork): DeviceNetwork {
    check(network.phase !== 'detached', 'not a member');
    if (network.phase === 'leaving') return network;
    return { ...network, phase: 'leaving', revision: advance(network) };
}

export function finishNetworkExit(network: DeviceNetwork): DeviceNetwork {
    check(network.phase === 'leaving', 'exit not confirmed');
    return { phase: 'detached', revision: advance(network) };
}
