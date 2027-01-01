import { check, decode, encode, isDigest, verify, type Identity } from '@keewebx/crypto';
import { isVerifiedRoster, type DeviceRoster } from './device-roster';
import { fields, items, validEpoch, validKey, validSignature } from './validation';

interface Binding {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly clientKey: string;
    readonly admission: string | null;
}

/** A snapshot of an admitted instance. Check membership again before committing
 * work. Neither a profile nor an old admission is a grant. */
export type ClientInstance = Binding & (
    { readonly role: 'owner'; readonly admission: null } |
    { readonly role: 'member' | 'headless'; readonly admission: string } |
    { readonly role: 'connect'; readonly admission: string; readonly origin: string }
);

/** Use the current locally verified roster, never a roster from a profile. */
export function rosterClient(roster: DeviceRoster, clientKey: string): ClientInstance {
    check(isVerifiedRoster(roster), 'unverified device roster');
    const { networkId, ownerKey } = roster;
    if (clientKey === ownerKey) {
        return Object.freeze({ networkId, ownerKey, clientKey, admission: null, role: 'owner' });
    }
    const member = roster.members.find(item => item.key === clientKey);
    check(member, 'unknown roster client');
    return Object.freeze({ networkId, ownerKey, clientKey, admission: member.admission,
        role: member.kind === 'headless' ? 'headless' : 'member' });
}

export type ClientType = 'web' | 'pwa' | 'headless' | 'userscript' | 'extension';
export type ClientCapability = 'push.receive.v1' | 'push.send.v1';

/** Self-reported information only. No roles, permissions, subscription
 * endpoints, private keys, per-site identifiers or online state belong here. */
export interface ClientDetails {
    readonly clientType: ClientType;
    readonly name: string;
    readonly version: string | null;
    readonly capabilities: readonly ClientCapability[];
    /** Uncompressed P-256 point in the same hex format as the identity key. */
    readonly vapidPublicKey: string | null;
}

export interface ClientProfile extends Binding, ClientDetails {
    readonly protocol: 1;
    readonly revision: number;
    readonly signature: string;
}

const detailFields = ['clientType', 'name', 'version', 'capabilities', 'vapidPublicKey'];
const profileFields = [...detailFields, 'networkId', 'ownerKey', 'clientKey', 'admission',
    'protocol', 'revision', 'signature'];

function details(instance: ClientInstance, input: ClientDetails): ClientDetails {
    const { clientType, name, version, vapidPublicKey } = input;
    const { role } = instance;
    check(role === 'connect' ? clientType === 'userscript' || clientType === 'extension' :
        role === 'headless' ? clientType === 'headless' : clientType === 'web' || clientType === 'pwa',
        'incompatible client type');
    check(typeof name === 'string' && name.length <= 50 && name === name.trim() &&
        !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name), 'client name');
    check(version === null || (typeof version === 'string' && /^[0-9][0-9A-Za-z.+-]{0,47}$/.test(version)),
        'client version');
    const capabilities = items(input.capabilities, 2);
    check(capabilities.every((item, i) => (item === 'push.receive.v1' || item === 'push.send.v1') &&
        (!i || capabilities[i - 1] < item)), 'client capabilities');
    check(capabilities.includes('push.send.v1') ?
        vapidPublicKey !== null && validKey(vapidPublicKey) && vapidPublicKey !== instance.clientKey &&
            vapidPublicKey !== instance.ownerKey : vapidPublicKey === null, 'invalid push key');
    return { clientType, name, version, capabilities: Object.freeze(capabilities), vapidPublicKey };
}

function body(instance: ClientInstance, revision: number, input: ClientDetails): Omit<ClientProfile, 'signature'> {
    const { networkId, ownerKey, clientKey, admission } = instance;
    check(isDigest(networkId) && validKey(ownerKey) && validKey(clientKey) && validEpoch(revision) &&
        (instance.role === 'owner' ? clientKey === ownerKey && admission === null :
            clientKey !== ownerKey && isDigest(admission)), 'invalid client binding');
    return { protocol: 1, networkId, ownerKey, clientKey, admission, revision, ...details(instance, input) };
}

function transcript(instance: ClientInstance, row: Omit<ClientProfile, 'signature'>) {
    // Bind Connect to the authenticated admission scope without publishing the site.
    return encode('kwx/client-profile/1', row.networkId, row.ownerKey, row.clientKey, row.admission,
        instance.role, instance.role === 'connect' ? instance.origin : null, row.revision,
        row.clientType, row.name, row.version, row.capabilities, row.vapidPublicKey);
}

async function verified(row: Omit<ClientProfile, 'signature'>, data: Uint8Array<ArrayBuffer>, signature: string) {
    check(validSignature(signature), 'client profile signature');
    await verify(row.clientKey, data, signature);
    if (row.vapidPublicKey) {
        await crypto.subtle.importKey('raw', decode(row.vapidPublicKey, 65),
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    }
    return Object.freeze({ ...row, signature });
}

export async function signClientProfile(me: Identity, instance: ClientInstance, revision: number,
    input: ClientDetails): Promise<ClientProfile> {
    check(me.publicKey === instance.clientKey, 'wrong client signer');
    fields(input, detailFields);
    const row = body(instance, revision, input);
    const data = transcript(instance, row);
    return verified(row, data, await me.sign(data.slice()));
}

export function sameClientBinding(a: Binding, b: Binding): boolean {
    return a.networkId === b.networkId && a.ownerKey === b.ownerKey &&
        a.clientKey === b.clientKey && a.admission === b.admission;
}

export async function verifyClientProfile(value: unknown, instance: ClientInstance): Promise<ClientProfile> {
    fields(value, profileFields);
    const profile = value as ClientProfile;
    check(profile.protocol === 1 && sameClientBinding(profile, instance), 'wrong client profile');
    const row = body(instance, profile.revision, profile);
    return verified(row, transcript(instance, row), profile.signature);
}

export function sameClientDetails(a: ClientDetails, b: ClientDetails): boolean {
    return a.clientType === b.clientType && a.name === b.name && a.version === b.version &&
        a.vapidPublicKey === b.vapidPublicKey && a.capabilities.length === b.capabilities.length &&
        a.capabilities.every((c, i) => b.capabilities[i] === c);
}

/** Compare verified snapshots at commit time. Re-signing the same revision
 * is idempotent. Re-admission requires an independently checked new binding. */
export function newerClientProfile(previous: ClientProfile | undefined, incoming: ClientProfile): boolean {
    if (!previous) return true;
    check(sameClientBinding(previous, incoming), 'client binding changed');
    check(previous.revision !== incoming.revision || sameClientDetails(previous, incoming), 'client profile fork');
    return incoming.revision > previous.revision;
}
