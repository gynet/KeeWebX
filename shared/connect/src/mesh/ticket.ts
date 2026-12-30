import { check, encode, hash, isDigest } from '@keewebx/crypto';

// A grant authorizes one dispatch from one live Headless process. No renewals.
export const maxQueryMs = 300_000;
export interface QueryTarget {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly nodeKey: string;
    readonly clientKey: string;
    readonly admission: string;
    readonly sourceId: string;
    readonly head: string;
}

interface Envelope {
    readonly id: string;
    readonly issued: number;
    readonly expires: number;
    readonly ciphertext: string;
}

export interface QueryTicket extends QueryTarget, Envelope {
    readonly routeSeed: string;
}

/** The requester has no use for a vault ID, revision history or backup digest. */
export interface SealedLogin extends Envelope {
    readonly binding: string;
}

export function exact(value: unknown, keys: string[]) {
    check(typeof value === 'object' && value !== null && !Array.isArray(value) &&
        Reflect.ownKeys(value).length === keys.length && keys.every(k => {
            const descriptor = Object.getOwnPropertyDescriptor(value, k);
            return descriptor?.enumerable && 'value' in descriptor;
        }), 'unexpected query fields');
}

export function queryKey(key: unknown): key is string {
    return typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
}

const envelope = ['id', 'issued', 'expires', 'ciphertext'];
function validateEnvelope({ id, issued, expires, ciphertext }: Envelope) {
    check(isDigest(id) && Number.isSafeInteger(issued) && issued > 0 &&
        Number.isSafeInteger(expires) && expires > issued && expires - issued <= maxQueryMs, 'invalid query lifetime');
    check(typeof ciphertext === 'string' && ciphertext.length >= 56 && ciphertext.length <= 135000 &&
        ciphertext.length % 2 === 0 && /^[0-9a-f]+$/.test(ciphertext), 'invalid sealed login');
}

export function validateTicket(ticket: QueryTicket) {
    exact(ticket, [...envelope, 'networkId', 'ownerKey', 'nodeKey', 'clientKey', 'admission', 'sourceId', 'head', 'routeSeed']);
    validateEnvelope(ticket);
    const { networkId, ownerKey, nodeKey, clientKey, admission, sourceId, head, routeSeed } = ticket;
    const keys = [ownerKey, nodeKey, clientKey];
    check(keys.every(queryKey) && new Set(keys).size === 3 &&
        [networkId, admission, sourceId, head, routeSeed].every(isDigest), 'invalid query target');
}

export function validateSealed(value: SealedLogin) {
    exact(value, [...envelope, 'binding']);
    validateEnvelope(value);
    check(isDigest(value.binding), 'invalid backup binding');
}

export function backupBinding({ sourceId, head }: Pick<QueryTarget, 'sourceId' | 'head'>) {
    return hash(encode('kwx/connect-backup/1', sourceId, head).buffer);
}

export async function toSealed(ticket: QueryTicket): Promise<SealedLogin> {
    validateTicket(ticket);
    const { id, issued, expires, ciphertext } = ticket;
    return Object.freeze({ id, issued, expires, ciphertext, binding: await backupBinding(ticket) });
}
