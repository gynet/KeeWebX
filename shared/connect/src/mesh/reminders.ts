import { nonce } from '@keewebx/crypto';
import { requireQuery } from './query-contract';

/** Optional metadata on an already authenticated, confidential lookup channel.
 * Never accepted as a query, a presence assertion or a grant. */
export interface ReminderOffer {
    readonly type: 'userscript' | 'extension';
    readonly name: string;
    readonly version: string;
    readonly vapidPublicKey: string;
}

export interface ReminderReply {
    readonly name: string;
    readonly vapidPublicKey: string;
    readonly endpoint: string | null;
    readonly expires: number;
}

export interface ReminderClient {
    offer(provider: string): Promise<ReminderOffer | undefined>;
    remember(provider: string, reply: ReminderReply): Promise<void>;
    received(provider: string): void;
}

export interface ReminderProvider {
    receive(offer: ReminderOffer, signal: AbortSignal): Promise<ReminderReply | undefined>;
}

// A ready ID is opaque to v1 clients. Only the provider's signed ready frame
// advertises support. 192 random bits remain and the ID grants no capability.
const marker = '6b777877616b6501';
export const readyId = (supported: boolean) => supported ? marker + nonce().slice(marker.length) : nonce();
export const supportsReminders = (id: string) => id.startsWith(marker);

function label(value: string) {
    return typeof value === 'string' && value.length > 0 && value.length <= 50 && value === value.trim() &&
        !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value);
}

function common(input: unknown, count: number) {
    requireQuery(input !== null && typeof input === 'object' && Object.keys(input).length === count);
    const { name, vapidPublicKey } = input as ReminderOffer;
    requireQuery(label(name) && typeof vapidPublicKey === 'string' && /^04[0-9a-f]{128}$/.test(vapidPublicKey));
    return { name, vapidPublicKey };
}

export function readOffer(input: unknown): ReminderOffer {
    const base = common(input, 4);
    const { type, version } = input as ReminderOffer;
    requireQuery((type === 'userscript' || type === 'extension') &&
        typeof version === 'string' && /^[0-9][0-9A-Za-z.+-]{0,47}$/.test(version));
    return Object.freeze({ ...base, type, version });
}

export function readReply(input: unknown): ReminderReply {
    const base = common(input, 4);
    const { endpoint, expires } = input as ReminderReply;
    requireQuery(Number.isSafeInteger(expires) && expires >= 0 &&
        (endpoint === null ? expires === 0 : typeof endpoint === 'string' &&
            endpoint.length <= 2048 && /^https:\/\/[^\s]+$/.test(endpoint) && expires > 0));
    return Object.freeze({ ...base, endpoint, expires });
}
