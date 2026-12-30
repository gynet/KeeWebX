import { check, encode, isDigest, verify } from '@keewebx/crypto';
import { exact, type FillGrant } from './delegation';

export interface LiveRequest {
    readonly id: string;
    readonly expires: number;
    readonly publicKey: string;
    readonly signature: string;
}

export const requestMs = 60_000;

export function checkLifetime(grant: FillGrant, expires: number) {
    const now = Date.now();
    check(Number.isSafeInteger(expires) && grant.issued <= now && now < expires &&
        expires <= grant.expires && expires <= now + requestMs, 'Expired Connect request');
}

/** Bind both signatures to this particular owner grant and disposable response key. */
export function requestScope(grant: FillGrant, request: Omit<LiveRequest, 'signature'>) {
    return ['kwx/connect-live/request/1', grant.id, grant.signature, grant.site, grant.clientKey, grant.memberKey,
        request.id, request.expires, request.publicKey] as const;
}

/** The host verifies owner authorization and tracks used request IDs separately. */
export async function verifyRequest(grant: FillGrant, request: LiveRequest): Promise<void> {
    exact(request, ['id', 'expires', 'publicKey', 'signature']);
    const message = { ...request };
    check(isDigest(message.id) && isDigest(message.publicKey) && typeof message.signature === 'string',
        'Invalid Connect request');
    checkLifetime(grant, message.expires);
    await verify(grant.clientKey, encode(...requestScope(grant, message)), message.signature);
    checkLifetime(grant, message.expires);
}
