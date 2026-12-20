import type { DiscoveryPolicy } from '../transport';

type Reply = 'subscribed' | 'accepted' | 'rejected' | 'rate_limited';
type DiscoveryEvent = Reply | 'refresh' | 'silent' | 'opened' | 'closed';
export type DiscoveryReporter = (event: DiscoveryEvent, relay: number) => void;

const checkInterval = 15_000;
const reportInterval = 60_000;
const silenceLimit = 90_000;
const refreshInterval = 180_000;
// Trystero backs off rejected announcements for up to fifteen minutes.
const relayCooldown = 900_000;
const earlyRefreshInterval = 60_000;

// Only inspect explicit Nostr acknowledgements. Ordinary events, including
// peer messages and announcements, need no parsing or storage here.
function reply(data: unknown): Reply | undefined {
    if (typeof data !== 'string' || data.length > 4096 || !/^\s*\[\s*"(?:EOSE|OK|CLOSED)"\s*,/.test(data)) return;
    try {
        const message = JSON.parse(data);
        if (!Array.isArray(message) || typeof message[1] !== 'string' || !message[1]) return;
        if (message[0] === 'EOSE') return message.length === 2 ? 'subscribed' : undefined;
        if (message[0] === 'OK') {
            if (message.length !== 4 || typeof message[2] !== 'boolean' || typeof message[3] !== 'string') return;
            if (message[2]) return 'accepted';
        } else if (message.length !== 3 || typeof message[2] !== 'string') return;
        return message.at(-1).startsWith('rate-limited:') ? 'rate_limited' : 'rejected';
    } catch { return; }
}

// Room restarts may reuse the same vendor socket. A replacement has a fresh
// reporting window, even when it opens immediately after the old one closes.
type Reports = WeakMap<WebSocket, Map<DiscoveryEvent, number>>;

function watchRelay(reports: Reports, limited: (now: number) => void) {
    const rooms = new Map<{ report?: DiscoveryReporter }, number>();
    let socket: WebSocket | undefined;
    let lastMessage = 0;
    let silent = false;
    let limitedUntil = 0;
    let retryAt = 0;
    let replacing = false;

    function report(event: DiscoveryEvent) {
        if (!socket) return;
        const now = Date.now();
        const times = reports.get(socket) ?? new Map<DiscoveryEvent, number>();
        const last = times.get(event);
        if (last !== undefined && (event === 'opened' || event === 'closed' || now - last < reportInterval)) return;
        times.set(event, now);
        reports.set(socket, times);
        const listeners = new Map<DiscoveryReporter, number>();
        for (const [room, ordinal] of rooms) {
            if (room.report && !listeners.has(room.report)) listeners.set(room.report, ordinal);
        }
        for (const [listener, ordinal] of listeners) {
            try { listener(event, ordinal); } catch { /* Diagnostics cannot interrupt discovery. */ }
        }
    }
    function opened() {
        lastMessage = Date.now();
        silent = false;
        report('opened');
    }
    function closed() { report('closed'); }
    function received(event: MessageEvent) {
        lastMessage = Date.now();
        silent = false;
        const result = reply(event.data);
        if (!result) return;
        if (result === 'rate_limited') {
            limited(lastMessage);
            const alreadyLimited = lastMessage < limitedUntil;
            limitedUntil = lastMessage + relayCooldown;
            if (alreadyLimited) return;
        }
        report(result);
    }
    function observe(next?: WebSocket) {
        if (next === socket) return;
        socket?.removeEventListener('open', opened);
        socket?.removeEventListener('close', closed);
        socket?.removeEventListener('message', received);
        socket = undefined;
        if (!next || (next.readyState !== 0 && next.readyState !== 1) ||
            typeof next.addEventListener !== 'function' || typeof next.removeEventListener !== 'function') return;
        socket = next;
        const limitedAt = reports.get(socket)?.get('rate_limited');
        if (limitedAt !== undefined) limitedUntil = Math.max(limitedUntil, limitedAt + relayCooldown);
        lastMessage = Date.now();
        silent = false;
        socket.addEventListener('open', opened);
        socket.addEventListener('close', closed);
        socket.addEventListener('message', received);
        if (replacing) {
            replacing = false;
            report('refresh');
        }
        if (next.readyState === 1) opened();
    }
    return {
        rooms, observe,
        get open() { return socket?.readyState === 1; },
        check(now: number) {
            if (!socket || replacing || now < limitedUntil || now - lastMessage <= silenceLimit ||
                (socket.readyState !== 0 && socket.readyState !== 1)) return;
            const stalled = socket;
            if (!silent) {
                silent = true;
                report('silent');
            }
            if (now < retryAt || socket !== stalled || !silent) return;
            // Leave the pooled client and all its subscriptions intact. Its
            // own close handler reopens just this socket and resubscribes.
            retryAt = now + refreshInterval;
            try {
                socket.close();
                replacing = true;
            } catch { /* A vendor-owned socket may be closing concurrently. */ }
        }
    };
}

/** The vendor shares discovery sockets across rooms. Only rooms that are
 * still waiting for a peer need this timer, never established RTC channels. */
export function createDiscoveryWatch(read: () => Record<string, WebSocket>) {
    const relays = new Map<string, ReturnType<typeof watchRelay>>();
    const reports: Reports = new WeakMap();
    // Room teardown can destroy the last socket. Retain only short-lived
    // per-service deadlines so replacing a room cannot reset them.
    const limits = new Map<string, { until: number; delay: number; expires: number }>();
    const early = new Map<string, number>();
    function limited(url: string, now: number) {
        // The first rejection pauses renewals for a minute. Repeated limits
        // double that interval, while healthy subscriptions stay in place.
        for (const [key, limit] of limits) if (limit.expires <= now) limits.delete(key);
        const previous = limits.get(url);
        const delay = previous ? Math.min(previous.delay * 2, relayCooldown) : earlyRefreshInterval;
        limits.set(url, { until: now + delay, delay, expires: now + relayCooldown });
        early.set(url, now + relayCooldown);
    }
    const policy: DiscoveryPolicy = {
        cooldownMs(urls) {
            const now = Date.now();
            return Math.max(0, ...urls.map(url => (limits.get(new URL(url).href)?.until ?? 0) - now));
        },
        reserveEarlyRefresh(urls) {
            if (globalThis.navigator?.onLine === false || (typeof document !== 'undefined' && document.hidden)) return false;
            const now = Date.now();
            const keys = urls.map(url => new URL(url).href);
            for (const [key, until] of early) if (until <= now) early.delete(key);
            if (keys.some(key => early.has(key))) return false;
            // A subscription for one room refreshes the vendor's shared batch.
            // Skip this extra attempt if all sockets are still opening.
            scan(false);
            if (!keys.some(key => relays.get(key)?.open)) return false;
            for (const key of keys) early.set(key, now + earlyRefreshInterval);
            return true;
        }
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    let lastTick = 0;
    function scan(check: boolean) {
        const now = Date.now();
        // Give queued message events one turn after a suspended browser wakes.
        const active = check && now - lastTick < 2 * checkInterval &&
            (typeof document === 'undefined' || !document.hidden) && globalThis.navigator?.onLine !== false;
        if (check) lastTick = now;
        // A native WebSocket may preserve the configured spelling of a bare
        // host, while the browser supplies a trailing slash.
        const sockets = new Map<string, WebSocket>();
        for (const socket of Object.values(read())) {
            try { sockets.set(new URL(socket.url).href, socket); }
            catch { /* Ignore sockets that cannot be matched to a room. */ }
        }
        for (const [url, relay] of relays) {
            relay.observe(sockets.get(url));
            if (active) relay.check(now);
        }
    }
    function watch(urls: readonly string[], report?: DiscoveryReporter) {
        const room = { report };
        for (const [index, url] of urls.entries()) {
            let relay = relays.get(url);
            if (!relay) {
                relay = watchRelay(reports, now => limited(url, now));
                relays.set(url, relay);
            }
            if (!relay.rooms.has(room)) relay.rooms.set(room, index + 1);
        }
        if (timer === undefined) {
            lastTick = Date.now();
            const handle = setInterval(() => scan(true), checkInterval) as ReturnType<typeof setInterval> & { unref?(): void };
            handle.unref?.();
            timer = handle;
        }
        scan(false);
        return () => {
            for (const url of urls) {
                const relay = relays.get(url);
                if (!relay?.rooms.delete(room) || relay.rooms.size) continue;
                relay.observe();
                relays.delete(url);
            }
            if (!relays.size) {
                clearInterval(timer);
                timer = undefined;
            }
        };
    }
    return { watch, policy };
}
