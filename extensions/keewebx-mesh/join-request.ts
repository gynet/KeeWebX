import { check, isDigest } from '@keewebx/crypto';
import { normalizeDeviceName } from '@keewebx/p2p/session';

/** A request is never a device, an admission, or a permission to receive vaults. */
export interface JoinRequest {
    networkId: string;
    ownerKey: string;
    inviterKey: string;
    applicantKey: string;
    applicantName: string;
    secret: string;
    expiresAt: number;
}

export interface JoinEntry {
    request: JoinRequest;
    role: 'applicant' | 'inviter' | 'owner';
    status: 'pending' | 'delivered' | 'approved' | 'declined' | 'admitted';
}

const fields = ['networkId', 'ownerKey', 'inviterKey', 'applicantKey', 'applicantName', 'secret', 'expiresAt'] as const;
export const requestLifetime = 24 * 60 * 60 * 1000;
export const maxRequestsPerMember = 4;

export function validateJoinRequest(value: unknown, now = Date.now()): asserts value is JoinRequest {
    check(value && typeof value === 'object' && Object.keys(value).length === fields.length &&
        fields.every(key => Object.prototype.hasOwnProperty.call(value, key)), 'invalid join request');
    const { networkId, ownerKey, inviterKey, applicantKey, applicantName, secret, expiresAt } = value as JoinRequest;
    const keys = [ownerKey, inviterKey, applicantKey];
    check(keys.every(key => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key)) &&
        new Set(keys).size === 3 && isDigest(networkId) && isDigest(secret) && secret !== networkId &&
        normalizeDeviceName(applicantName) === applicantName, 'invalid join request');
    check(Number.isSafeInteger(expiresAt) && expiresAt > now &&
        expiresAt <= now + requestLifetime + 600_000, 'expired join request');
}

export function sameRequest(a: JoinRequest, b: JoinRequest) {
    return fields.every(key => a[key] === b[key]);
}
