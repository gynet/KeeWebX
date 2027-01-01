/** Receiver-only Push API. No endpoint, user, site or vault data in localStorage.
 * An independent narrow registration belongs to one authenticated admission.
 * Browser storage and notification permission are still shared by the origin.
 */
export interface NotificationPeer {
    readonly networkId: string;
    readonly ownerKey: string;
    readonly admission: string;
    readonly clientKey: string;
}

export interface SenderHint {
    readonly key: string;
    readonly type?: 'userscript' | 'extension';
    readonly name?: string;
    readonly version?: string;
    readonly enabled?: boolean;
}

const prefix = 'kwx.reminder.1.';
const identity = (p: NotificationPeer) => prefix + [p.networkId, p.ownerKey, p.clientKey, p.admission].join('.');
export const notificationChange = 'keewebx-notification-binding';

function bytes(key: string) {
    if (!/^04[0-9a-f]{128}$/.test(key)) throw Error('Invalid sender');
    return Uint8Array.from(key.match(/../g)!, b => parseInt(b, 16));
}

export function canNotify() {
    return !!(globalThis.isSecureContext && globalThis.navigator?.serviceWorker &&
        typeof globalThis.Notification?.requestPermission === 'function' && globalThis.PushManager);
}

// Every opt-out or key change invalidates in-flight permission and subscription
// work, including interactions in a different tab on the same origin.
type StoredHint = SenderHint & { readonly generation?: string };

export function senderHint(peer: NotificationPeer): StoredHint | undefined {
    try {
        const value = JSON.parse(localStorage.getItem(identity(peer)) || 'null');
        if (!value || typeof value.key !== 'string' || !/^04[0-9a-f]{128}$/.test(value.key) ||
            value.key === peer.ownerKey || value.key === peer.clientKey ||
            (value.enabled !== undefined && typeof value.enabled !== 'boolean')) return;
        const { key, name, version, type, generation, enabled } = value;
        if (name !== undefined && (typeof name !== 'string' || name.length > 50 ||
            /[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(name))) return;
        if (version !== undefined && (typeof version !== 'string' || !/^[0-9][0-9A-Za-z.+-]{0,47}$/.test(version))) return;
        if (type !== undefined && type !== 'userscript' && type !== 'extension') return;
        return { key, name, type, version, generation, enabled };
    } catch { /* Storage may be disabled. */ }
}

function save(peer: NotificationPeer, hint?: StoredHint) {
    if (hint) localStorage.setItem(identity(peer), JSON.stringify(hint));
    else localStorage.removeItem(identity(peer));
    globalThis.window?.dispatchEvent(new Event(notificationChange));
}

async function workerScope(peer: NotificationPeer) {
    const bytes = new TextEncoder().encode(identity(peer));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const id = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
    return new URL('connect-port/wake/' + id + '/', document.baseURI).href;
}

async function existing(peer: NotificationPeer) {
    if (!globalThis.navigator?.serviceWorker) return;
    const scope = await workerScope(peer);
    const registration = await navigator.serviceWorker.getRegistration(scope);
    if (registration?.scope === scope) return registration;
}

// Serialize worker changes by admission, including across tabs when supported.
// Invalidate the local hint before queueing removal so a pending subscribe
// cannot publish an endpoint while revocation waits on the browser.
const workers = new Map<string, Promise<void>>();
async function changeWorker(peer: NotificationPeer, change: () => Promise<void>) {
    const id = identity(peer);
    if (globalThis.navigator?.locks) return navigator.locks.request(id, change);
    const next = (workers.get(id) ?? Promise.resolve()).then(change, change);
    workers.set(id, next);
    try { await next; }
    finally { if (workers.get(id) === next) workers.delete(id); }
}

async function removeWorker(registration?: ServiceWorkerRegistration) {
    if (!registration) return;
    try {
        const subscription = await registration.pushManager.getSubscription();
        if (subscription && !await subscription.unsubscribe()) throw Error('Unsubscribe failed');
    } finally {
        await registration.unregister();
    }
}

export async function disableNotifications(peer: NotificationPeer, forget = false) {
    const hint = senderHint(peer);
    try {
        save(peer, forget || !hint ? undefined : { ...hint, enabled: false, generation: crypto.randomUUID() });
    } finally {
        await changeWorker(peer, async () => removeWorker(await existing(peer)));
    }
}

/** Scope cleanup to one committed network snapshot. A new admission on the
 * same key and a change of network owner both require a new opt-in. */
export async function pruneNotificationPeers(networkId: string, allowed: readonly NotificationPeer[]) {
    if (typeof localStorage === 'undefined') return;
    const keep = new Set(allowed.map(identity));
    const removed: NotificationPeer[] = [];
    for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (!key?.startsWith(prefix + networkId + '.') || keep.has(key)) continue;
        const parts = key.slice(prefix.length).split('.');
        if (parts.length !== 4 || parts[0] !== networkId) continue;
        const [, ownerKey, clientKey, admission] = parts;
        removed.push({ networkId, ownerKey, clientKey, admission });
    }
    await Promise.all(removed.map(peer => disableNotifications(peer, true)));
}

export async function observeSender(peer: NotificationPeer, hint: SenderHint, current: () => boolean) {
    if (!current() || hint.key === peer.ownerKey || hint.key === peer.clientKey) return;
    const previous = senderHint(peer);
    if (previous?.key === hint.key && previous.name === hint.name &&
        previous.version === hint.version && previous.type === hint.type) return;
    await crypto.subtle.importKey('raw', bytes(hint.key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const latest = senderHint(peer);
    if (!current() || previous?.key !== latest?.key || previous?.generation !== latest?.generation) return;
    const { key, name, version, type } = hint;
    const sameKey = latest?.key === key;
    save(peer, { key, name, version, type, enabled: sameKey ? latest.enabled : undefined,
        generation: sameKey ? latest.generation : crypto.randomUUID() });
    if (latest && !sameKey) await changeWorker(peer, async () => removeWorker(await existing(peer)));
}

function subscriptionMatches(subscription: PushSubscription, key: string) {
    const expected = bytes(key);
    const registered = new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0));
    return registered.length === expected.length && registered.every((v, i) => v === expected[i]) &&
        (subscription.expirationTime === null || subscription.expirationTime > Date.now());
}

async function activeWorker(peer: NotificationPeer, key: string) {
    const hint = senderHint(peer);
    if (!canNotify() || Notification.permission !== 'granted' || !hint?.enabled || hint.key !== key) return;
    const registration = await existing(peer);
    const subscription = await registration?.pushManager.getSubscription();
    const latest = senderHint(peer);
    if (latest?.enabled && latest.key === key && latest.generation === hint.generation &&
        Notification.permission === 'granted' && registration && subscription && subscriptionMatches(subscription, key)) {
        return { registration, subscription };
    }
}

export async function activeSubscription(peer: NotificationPeer, key: string) {
    return (await activeWorker(peer, key))?.subscription;
}

/** A local scheduling hint, never evidence of a request or a permission.
 * Match the actual sending worker to this admission, not just its script URL. */
export async function notificationWake(event: MessageEvent, peer: NotificationPeer) {
    const { data, source } = event;
    if (!event.isTrusted || !source || event.ports.length || data?.kind !== 'keewebx-connect-wake-v1' ||
        !Number.isSafeInteger(data.at) || Object.keys(data).length !== 2 ||
        event.origin !== new URL(document.baseURI).origin) return;
    const recent = () => Date.now() >= data.at && Date.now() - data.at < 15_000;
    const hint = senderHint(peer);
    if (!recent() || !hint?.enabled) return;
    const worker = await activeWorker(peer, hint.key);
    if (!worker || worker.registration.active !== source) return;
    return () => {
        const now = senderHint(peer);
        return recent() && now?.enabled === true && now.generation === hint.generation && now.key === hint.key &&
            Notification.permission === 'granted' && worker.registration.active === source;
    };
}

// Call directly from a trusted user gesture. In particular iOS requires a Home Screen app.
export async function enableNotifications(peer: NotificationPeer, verify: () => Promise<void>) {
    const hint = senderHint(peer);
    if (!hint || !canNotify() || !navigator.userActivation?.isActive ||
        await Notification.requestPermission() !== 'granted') throw Error('Permission required');
    const current = () => {
        const latest = senderHint(peer);
        if (Notification.permission !== 'granted' || latest?.key !== hint.key ||
            latest.generation !== hint.generation) throw Error('Sender changed');
        return latest;
    };
    await verify();
    const scope = await workerScope(peer);
    await changeWorker(peer, async () => {
        current();
        const registration = await navigator.serviceWorker.register(new URL('connect-port/worker.js', document.baseURI), {
            scope, updateViaCache: 'none'
        });
        if (registration.scope !== scope) throw Error('Unexpected worker');
        try {
            const limit = performance.now() + 8000;
            while (!registration.active || registration.active.state !== 'activated') {
                current();
                if (performance.now() > limit) throw Error('Registration timed out');
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            const manager = registration.pushManager;
            let subscription = await manager.getSubscription();
            if (subscription && !subscriptionMatches(subscription, hint.key)) {
                if (!await subscription.unsubscribe()) throw Error('Unsubscribe failed');
                subscription = null;
            }
            await verify();
            current();
            subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(hint.key) });
            await verify();
            if (!subscriptionMatches(subscription, hint.key)) throw Error('Sender changed');
            save(peer, { ...current(), enabled: true });
        } catch (error) {
            // The hint may already have been erased. Clean up this exact
            // registration without reviving it or touching the app worker.
            await removeWorker(registration).catch(() => {});
            throw error;
        }
    });
}

export async function testNotification(peer: NotificationPeer) {
    const hint = senderHint(peer);
    if (!hint?.enabled) throw Error('Not subscribed');
    const active = await activeWorker(peer, hint.key);
    if (!active) throw Error('Not subscribed');
    await active.registration.showNotification('KeeWebX', { body: 'Notifications are enabled on this device.', tag: 'kwx-test' });
}
