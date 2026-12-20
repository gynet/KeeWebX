import { check, encode, isDigest, verify, type Identity } from '@keewebx/crypto';
import { validName } from './catalog';

/** One vault snapshot, forwarded by one Headless node to one recipient.
 * The vault owner can be different from the owner of the Mesh. */
export interface OfflineGrant {
    networkId: string;
    roster: string;
    owner: string;
    node: string;
    recipient: string;
    sourceId: string;
    id: string;
    name: string;
    head: string;
    signature: string;
}

type Body = Omit<OfflineGrant, 'signature'>;
const inputFields = ['networkId', 'roster', 'node', 'recipient', 'sourceId', 'id', 'name', 'head'] as const;
const grantFields = [...inputFields, 'owner', 'signature'] as const;
const validSignature = (value: string) => typeof value === 'string' && /^[0-9a-f]{128}$/.test(value);
const validKey = (value: string) => typeof value === 'string' && /^04[0-9a-f]{128}$/.test(value);

// Copy only the exact, own data fields before any asynchronous operation.
// Never forward extra properties, nested grants or serialization hooks.
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, string> {
    check(value && typeof value === 'object' && !Array.isArray(value) &&
        Reflect.ownKeys(value).length === keys.length, 'offline grant fields');
    const copy = {} as Record<K, string>;
    for (const key of keys) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        check(field?.enumerable && typeof field.value === 'string', 'offline grant fields');
        copy[key] = field.value;
    }
    return copy;
}

function message({ networkId, roster, owner, node, recipient, sourceId, id, name, head }: Body) {
    check(isDigest(networkId) && validSignature(roster), 'offline grant roster');
    const keys = [owner, node, recipient];
    check(keys.every(validKey) && new Set(keys).size === 3, 'offline grant devices');
    check(isDigest(sourceId) && isDigest(id) && validName(name) && isDigest(head), 'offline grant snapshot');
    return encode('kwx/offline-grant/1', networkId, roster, owner, node, recipient, sourceId, id, name, head);
}

async function verified(body: Body, data: Uint8Array<ArrayBuffer>, signature: string): Promise<OfflineGrant> {
    check(validSignature(signature), 'offline grant signature');
    await verify(body.owner, data, signature);
    return Object.freeze({ ...body, signature });
}

export async function signOfflineGrant(me: Identity,
    value: Omit<OfflineGrant, 'signature' | 'owner'>): Promise<OfflineGrant> {
    const body = { ...fields(value, inputFields), owner: me.publicKey };
    const data = message(body);
    return verified(body, data, await me.sign(data.slice()));
}

/** Authenticate the source only. The caller must match the active roster,
 * local identities, authorized offer and encrypted snapshot independently. */
export async function verifyOfflineGrant(value: unknown): Promise<OfflineGrant> {
    const { signature, ...body } = fields(value, grantFields);
    return verified(body, message(body), signature);
}

const maxBytes = 512 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function encodeOffline(value: unknown): ArrayBuffer {
    let text: string | undefined;
    try { text = JSON.stringify(value); }
    catch { throw Error('offline encoding'); }
    check(text !== undefined, 'offline encoding');
    check(text.length <= maxBytes, 'offline size');
    const bytes = encoder.encode(text);
    check(bytes.byteLength <= maxBytes, 'offline size');
    return bytes.buffer;
}

export function decodeOffline(bytes?: ArrayBuffer): unknown {
    check(bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxBytes, 'offline size');
    // JSON parser exceptions can include private fragments from the frame.
    try { return JSON.parse(decoder.decode(bytes)); }
    catch { throw Error('offline encoding'); }
}
