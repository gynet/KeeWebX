import { webPushAudience } from './push-endpoint';
export { webPushAudience } from './push-endpoint';
import { check, generateIdentity, hex } from '@keewebx/crypto';

export interface WebPushIdentity {
    /** Uncompressed P-256 point, encoded for PushManager and VAPID. */
    readonly applicationServerKey: string;
    readonly privateKey: CryptoKey;
}

export type WebPushResult = 'accepted' | 'gone' | 'revoked' | 'unbound' | 'duplicate' | 'throttled' | 'failed';

export interface WebPushOptions {
    readonly subject?: string;
    readonly now?: () => number;
    /** Trusted transport for tests or a host with native no-follow enforcement. */
    readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
    readonly signal?: AbortSignal;
    /** Recheck the current grant after signing and before sending. */
    readonly current?: () => boolean;
}

export interface WebPushSender {
    bind(endpoint: string): void;
    revoke(): void;
    wake(eventId: string, signal?: AbortSignal): Promise<WebPushResult>;
}

const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
const claimedKeys = new WeakSet<CryptoKey>();
const utf8 = new TextEncoder();
const ttl = 30;

function base64url(bytes: Uint8Array) {
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function publicBytes(value: string) {
    check(typeof value === 'string' && /^[A-Za-z0-9_-]{87}$/.test(value), 'invalid VAPID key');
    const raw = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0));
    check(raw[0] === 4 && base64url(raw) === value, 'invalid VAPID key');
    return raw;
}

/** Create a fresh signing key per peer. Keep it separate from membership keys. */
export async function generateWebPushIdentity() {
    const { privateKey, publicKey } = await generateIdentity();
    const bytes = await crypto.subtle.exportKey('raw', publicKey);
    return Object.freeze({ privateKey, applicationServerKey: base64url(new Uint8Array(bytes)),
        vapidPublicKey: hex(bytes) });
}

async function authorization(aud: string, sub: string, now: number, privateKey: CryptoKey, key: string) {
    const header = base64url(utf8.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const payload = base64url(utf8.encode(JSON.stringify({ aud, sub, exp: Math.floor(now / 1000) + 60 })));
    const data = utf8.encode(header + '.' + payload);
    const signature = await crypto.subtle.sign(algorithm, privateKey, data);
    // Persisted public and private halves could be out of sync after rotation.
    const verify = await crypto.subtle.importKey('raw', publicBytes(key),
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    check(await crypto.subtle.verify(algorithm, verify, signature, data), 'mismatched VAPID key');
    return `vapid t=${header}.${payload}.${base64url(new Uint8Array(signature))}, k=${key}`;
}

/** The owner of a live grant supplies the endpoint over an authenticated channel.
 * One sender, one subscription, no payload or retry queue. Event IDs stay local.
 * A successful POST confirms provider acceptance only.
 */
export function createWebPushSender(identity: WebPushIdentity, options: WebPushOptions = {}): WebPushSender {
    const { applicationServerKey, privateKey } = identity;
    const { subject = 'https://keewebx.app', now = Date.now, current, signal } = options;
    const send = options.fetch ?? globalThis.fetch.bind(globalThis);
    check(typeof subject === 'string' && subject.length <= 256 &&
        (/^mailto:[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/.test(subject) ||
        (/^https:\/\/[a-zA-Z0-9.-]+$/.test(subject) && new URL(subject).origin === subject)), 'invalid VAPID contact');
    publicBytes(applicationServerKey);
    check(privateKey.type === 'private' && privateKey.extractable === false &&
        privateKey.algorithm.name === 'ECDSA' && 'namedCurve' in privateKey.algorithm &&
        privateKey.algorithm.namedCurve === 'P-256' &&
        privateKey.usages.includes('sign') && !claimedKeys.has(privateKey), 'dedicated VAPID key required');
    claimedKeys.add(privateKey);
    const recent = new Map<string, number>();
    let endpoint: string | undefined;
    let terminal: 'gone' | 'revoked' | undefined;
    let active: AbortController | undefined;
    let next = 0;

    function stop(reason: 'gone' | 'revoked') {
        terminal ??= reason;
        signal?.removeEventListener('abort', revoke);
        endpoint = undefined;
        recent.clear();
        active?.abort();
    }

    function revoke() { stop('revoked'); }
    if (signal?.aborted) revoke();
    else signal?.addEventListener('abort', revoke, { once: true });

    function bind(value: string) {
        check(!terminal && (!endpoint || endpoint === value), 'push binding unavailable');
        webPushAudience(value);
        endpoint = value;
    }

    function permitted() {
        if (terminal) return false;
        try {
            if (!current || current()) return !terminal;
        } catch { /* Losing the grant ends this sender. */ }
        revoke();
        return false;
    }

    async function wake(eventId: string, cancel?: AbortSignal): Promise<WebPushResult> {
        if (cancel?.aborted || !permitted()) return terminal ?? 'revoked';
        if (!endpoint) return 'unbound';
        if (typeof eventId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(eventId)) return 'failed';
        const time = now();
        if (!Number.isSafeInteger(time) || time < 0) return 'failed';
        for (const [id, until] of recent) if (until <= time) recent.delete(id);
        if (recent.has(eventId)) return 'duplicate';
        if (active || time < next) return 'throttled';
        recent.set(eventId, time + 300_000);
        next = time + ttl * 1000;
        const controller = active = new AbortController();
        const abort = () => controller.abort();
        cancel?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, 5000);
        try {
            const auth = await authorization(webPushAudience(endpoint), subject, time, privateKey, applicationServerKey);
            if (!permitted() || cancel?.aborted) return terminal ?? 'revoked';
            if (controller.signal.aborted || now() >= next) return 'failed';
            const init: RequestInit & { cache: 'no-store' } = {
                method: 'POST', headers: { Authorization: auth, TTL: String(ttl) },
                credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
                cache: 'no-store', signal: controller.signal
            };
            const response = await send(endpoint, init);
            void response.body?.cancel().catch(() => {});
            if (!permitted() || cancel?.aborted) return terminal ?? 'revoked';
            if (controller.signal.aborted || response.redirected || (response.url && response.url !== endpoint)) {
                return 'failed';
            }
            if (response.status === 404 || response.status === 410) {
                stop('gone');
                return 'gone';
            }
            return response.status === 201 || response.status === 202 ? 'accepted' : 'failed';
        } catch {
            // Errors can contain subscription URLs. Never propagate provider details.
            return terminal ?? (cancel?.aborted ? 'revoked' : 'failed');
        } finally {
            clearTimeout(timer);
            cancel?.removeEventListener('abort', abort);
            active = undefined;
        }
    }

    return Object.freeze({ bind, revoke, wake });
}
