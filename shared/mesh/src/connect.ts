import { check, encode, isDigest, verify, type Identity } from '@keewebx/crypto';
import { assertNetworkCurrent, readDeviceNetwork, type DeviceNetwork } from './device-network';
import type { ClientInstance } from './client-profile';
import { fields, maxMembers, validKey, validSignature } from './validation';

/** A restricted member never appears in a device roster, catalog, introduction or vault ACL.
 * Only the pinned Network Owner records this admission, after authenticated pairing.
 */
export interface ConnectDirectory {
    readonly network: DeviceNetwork;
    readonly devices: readonly { readonly key: string }[];
}

export interface ConnectAdmission {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly clientKey: string;
    readonly admission: string;
    readonly origin: string;
}

export interface ConnectMember extends ConnectAdmission {
    readonly role: 'connect';
    readonly permission: 'fill';
    readonly signature: string;
}

function transcript({ networkId, ownerKey, clientKey, admission, origin }: ConnectAdmission) {
    check(isDigest(networkId) && isDigest(admission) && validKey(ownerKey) && validKey(clientKey) &&
        ownerKey !== clientKey, 'invalid Connect admission');
    check(typeof origin === 'string' && origin.length <= 512, 'invalid Connect site');
    // Only this versioned, non-URL scope represents an entire browser. Use
    // a distinct signature domain and preserve the exact legacy transcript.
    if (origin === 'urn:keewebx:connect:sites:1') {
        return encode('kwx/mesh/connect/sites/1', networkId, ownerKey, clientKey, admission, origin, 'connect', 'fill');
    }
    const url = new URL(origin);
    check(url.protocol === 'https:' && url.origin === origin && !url.hostname.endsWith('.'), 'invalid Connect site');
    return encode('kwx/mesh/connect/1', networkId, ownerKey, clientKey, admission, origin, 'connect', 'fill');
}

// A verified signature records who issued the decision. It can never reactivate a grant.
export async function verifyConnectMember(value: ConnectMember, expected: ConnectAdmission) {
    fields(value, ['networkId', 'ownerKey', 'clientKey', 'admission', 'origin', 'role', 'permission', 'signature']);
    const { networkId, ownerKey, clientKey, admission, origin, role, permission, signature } = value;
    check(role === 'connect' && permission === 'fill' && validSignature(signature) &&
        networkId === expected.networkId && ownerKey === expected.ownerKey && clientKey === expected.clientKey &&
        admission === expected.admission && origin === expected.origin, 'unexpected Connect member');
    await verify(ownerKey, transcript(value), signature);
    return Object.freeze({ networkId, ownerKey, clientKey, admission, origin, role } satisfies ClientInstance);
}

export interface ConnectLease {
    readonly member: ConnectMember;
    readonly signal: AbortSignal;
    permits(peer: string, origin: string): boolean;
}

/** One live owner session. Closing it drops all grants. A new session requires a fresh invitation.
 * The signed record is never a bearer token or an instruction to a remote provider.
 */
export class ConnectMembers {
    private readonly baseline: DeviceNetwork;
    private readonly active = new Map<string, { member: ConnectMember; lifetime: AbortController }>();
    private readonly used = new Set<string>();
    private closed = false;

    constructor(private readonly owner: Identity, private readonly directory: () => ConnectDirectory) {
        this.baseline = readDeviceNetwork(directory().network);
        this.check();
    }

    get networkId() {
        this.check();
        return this.baseline.networkId!;
    }

    private check(clientKey?: string) {
        const { network, devices } = this.directory();
        assertNetworkCurrent(this.baseline, network);
        check(!this.closed && network.phase === 'joined' && network.role === 'owner' &&
            network.ownerKey === this.owner.publicKey, 'active Mesh owner required');
        check(!clientKey || !devices.some(device => device.key === clientKey), 'dedicated Connect key required');
    }

    /** Reserve after code confirmation and a signed join. Revoke if pairing fails to finish. */
    async admit(paired: ConnectAdmission, signal: AbortSignal): Promise<ConnectLease> {
        // Project the public fields explicitly. The pair secret must never enter a membership record.
        const { networkId, ownerKey, clientKey, origin, admission } = paired;
        const publicFields = { networkId, ownerKey, clientKey, origin, admission };
        const validate = () => {
            this.check(clientKey);
            check(!signal.aborted && networkId === this.baseline.networkId && ownerKey === this.baseline.ownerKey &&
                !this.used.has(admission) && !this.active.has(clientKey) && this.active.size < maxMembers,
                'Connect admission unavailable');
        };
        validate();
        const signature = await this.owner.sign(transcript(publicFields));
        const member: ConnectMember = Object.freeze({ ...publicFields, signature, role: 'connect', permission: 'fill' });
        await verifyConnectMember(member, publicFields);
        validate();
        const lifetime = new AbortController();
        this.used.add(admission);
        this.active.set(clientKey, { member, lifetime });
        return Object.freeze({
            member, signal: lifetime.signal,
            permits: (peer: string, target: string) => {
                if (this.active.get(clientKey)?.member !== member) return false;
                try { this.check(clientKey); } catch {
                    this.revoke(member);
                    return false;
                }
                return clientKey === peer && target === origin;
            }
        });
    }

    revoke({ clientKey, admission }: Pick<ConnectMember, 'clientKey' | 'admission'>) {
        const seat = this.active.get(clientKey);
        if (!seat || seat.member.admission !== admission) return false;
        this.active.delete(clientKey);
        seat.lifetime.abort();
        return true;
    }

    close() {
        this.closed = true;
        for (const { member } of this.active.values()) this.revoke(member);
    }
}
