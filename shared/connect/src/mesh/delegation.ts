import { check, encode, hash, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import type { ConnectLink } from './pair';
import { isMeshFillOrigin } from './protocol';

// Fresh owner approval is required after this window. Offline grants are not renewable by a node.
export const maxDelegationMs = 15 * 60_000;

export interface MemberTarget {
    readonly nodeKey: string;
    readonly memberKey: string;
    readonly vaultId: string;
    readonly rosterSignature: string;
}

interface Body extends MemberTarget {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly clientKey: string;
    readonly admission: string;
    readonly site: string;
    readonly id: string;
    readonly issued: number;
    readonly expires: number;
}

export interface FillGrant extends Body {
    readonly signature: string;
}

export function exact(value: unknown, keys: string[]) {
    check(typeof value === 'object' && value !== null && !Array.isArray(value) &&
        Reflect.ownKeys(value).length === keys.length && keys.every(k => {
            const descriptor = Object.getOwnPropertyDescriptor(value, k);
            return descriptor?.enumerable && 'value' in descriptor;
        }), 'unexpected Connect fields');
}

export function queryKey(key: unknown): key is string {
    return typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
}

export function siteTag(id: string, origin: string) {
    check(isDigest(id) && isMeshFillOrigin(origin), 'invalid Connect site');
    return hash(encode('kwx/connect-site/1', id, origin).buffer);
}

function transcript(value: Body) {
    const { id, issued, expires, networkId, ownerKey, clientKey, admission, nodeKey, memberKey,
        rosterSignature, site, vaultId } = value;
    const keys = [ownerKey, clientKey, memberKey, nodeKey];
    check(keys.every(queryKey) && new Set(keys).size === keys.length &&
        [id, networkId, admission, site, vaultId].every(isDigest) &&
        typeof rosterSignature === 'string' && /^[0-9a-f]{128}$/.test(rosterSignature), 'invalid Connect authority');
    check(Number.isSafeInteger(issued) && issued > 0 && Number.isSafeInteger(expires) &&
        expires > issued && expires - issued <= maxDelegationMs, 'invalid Connect lifetime');
    return encode('kwx/connect-live/1', 'fill-once', id, issued, expires, networkId, rosterSignature, ownerKey,
        clientKey, admission, nodeKey, memberKey, site, vaultId);
}

export async function issueFillGrant(owner: Identity, link: ConnectLink, target: MemberTarget, ttlMs: number) {
    const { networkId, ownerKey, clientKey, admission, origin } = link;
    const { nodeKey, memberKey, rosterSignature, vaultId } = target;
    check(owner.publicKey === ownerKey && Number.isSafeInteger(ttlMs), 'unexpected issuer');
    const id = nonce(), issued = Date.now();
    const body = { id, networkId, ownerKey, clientKey, admission, nodeKey, memberKey, rosterSignature, vaultId,
        issued, expires: issued + ttlMs, site: await siteTag(id, origin) };
    const signature = await owner.sign(transcript(body));
    return verifyFillGrant({ ...body, signature }, { networkId, ownerKey });
}

/** The pins must come from the local pairing, never from the presented grant. */
export async function verifyFillGrant(input: FillGrant, pin: Pick<FillGrant, 'networkId' | 'ownerKey'>) {
    exact(input, ['id', 'networkId', 'ownerKey', 'clientKey', 'admission', 'nodeKey', 'memberKey',
        'rosterSignature', 'vaultId', 'issued', 'expires', 'site', 'signature']);
    const grant = Object.freeze({ ...input });
    check(grant.networkId === pin.networkId && grant.ownerKey === pin.ownerKey &&
        typeof grant.signature === 'string' && /^[0-9a-f]{128}$/.test(grant.signature), 'unexpected Connect owner');
    await verify(pin.ownerKey, transcript(grant), grant.signature);
    const now = Date.now();
    check(now >= grant.issued && now < grant.expires, 'expired Connect grant');
    return grant;
}

/** Bound both suspension and backwards wall-clock changes. */
export function validUntil(expires: number) {
    const start = Date.now(), deadline = performance.now() + (expires - start);
    return () => {
        const now = Date.now();
        return now >= start && now < expires && performance.now() < deadline;
    };
}
