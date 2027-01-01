import { storageKey } from 'comp/settings/storage-namespace';
import { RuntimeInfo } from 'const/runtime-info';
import manifest from './package.json';

// No string payloads. In particular, never retain peers, addresses, SDP,
// provider responses, exceptions, URLs, vault identifiers or device names.
const events = [
    'web.started', 'web.hidden', 'web.visible', 'web.network_changed', 'web.offline', 'web.online',
    'discovery.started', 'discovery.negotiating', 'discovery.idle', 'discovery.timeout',
    'discovery.retry', 'discovery.unavailable', 'discovery.opened', 'discovery.closed',
    'discovery.accepted', 'discovery.rejected', 'discovery.rate_limited', 'discovery.refresh',
    'discovery.subscribed', 'discovery.silent', 'webrtc.direct', 'webrtc.relay',
    'pair.scan_failed', 'pair.inviting', 'pair.joining', 'pair.direct_only', 'pair.fallback_allowed', 'pair.relay_only',
    'pair.custom_turn', 'pair.negotiating', 'pair.retry', 'pair.turn_requested', 'pair.turn_ready',
    'pair.turn_failed', 'pair.turn_unanswered', 'pair.direct_connected', 'pair.turn_connected',
    'pair.custom_connected', 'pair.compare', 'pair.requested', 'pair.complete', 'pair.cancelled',
    'pair.failed', 'pair.failed.relay', 'pair.failed.peer', 'pair.failed.timeout', 'pair.failed.expired',
    'pair.failed.handshake', 'pair.failed.interrupted', 'pair.failed.different-network', 'pair.failed.connect-disabled',
    'pair.failed.create-first', 'pair.failed.duplicate', 'pair.failed.changed', 'pair.failed.read-failed',
    'pair.failed.save-failed', 'pair.failed.unconfirmed',
    'peer.headless', 'peer.online', 'peer.disconnected', 'peer.interrupted', 'peer.sleep_gap',
    'heartbeat.sent', 'heartbeat.ack', 'heartbeat.failed', 'heartbeat.timeout',
    'snapshot.requested', 'snapshot.deferred', 'snapshot.confirmed'
] as const;

type EventName = typeof events[number];
export type PairLogEvent = Extract<EventName, `pair.${string}`>;
interface Details {
    relay?: number;
    peerSlot?: number;
    durationMs?: number;
    retryMs?: number;
}
interface Row extends Details {
    event: EventName;
    timestamp: string;
}

const key = storageKey('mesh.connectionLog.v1');
const capacity = 160;
const retention = 30 * 60_000;

function slot(value: unknown, max: number) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max) return value;
}

function duration(value: unknown) {
    if (typeof value === 'number' && value >= 0 && value < 86_400_000) return Math.round(value);
}

// Rebuild the allowlisted shape on read as well. A previous page may have
// left unrelated, outdated or malformed content in this tab's storage.
function sanitize(value: Partial<Row>, now: number): Row | undefined {
    if (!value?.event || !events.includes(value.event) || typeof value.timestamp !== 'string') return;
    const time = Date.parse(value.timestamp);
    if (!Number.isFinite(time) || now - time > retention || time > now) return;
    return {
        timestamp: new Date(time).toISOString(), event: value.event,
        relay: slot(value.relay, 8), peerSlot: slot(value.peerSlot, 65535),
        durationMs: duration(value.durationMs), retryMs: duration(value.retryMs)
    };
}

export function createConnectionLog(storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
    const listeners = new Set<() => void>();
    let rows: Row[] = [];
    let loaded = false;
    function read(now: number) {
        if (!loaded) {
            loaded = true;
            try {
                const input = storage().getItem(key);
                if (input && input.length <= 64 * 1024) {
                    const saved = JSON.parse(input);
                    if (Array.isArray(saved)) {
                        for (const value of saved.slice(-capacity)) {
                            const row = sanitize(value, now);
                            if (row) rows.push(row);
                        }
                    }
                }
            } catch { /* Keep using memory when tab storage is unavailable. */ }
        }
        rows = rows.filter(row => now - Date.parse(row.timestamp) <= retention);
    }
    function changed() {
        try {
            if (rows.length) storage().setItem(key, JSON.stringify(rows));
            else storage().removeItem(key);
        } catch { /* Recording must never interrupt Mesh. */ }
        for (const callback of listeners) {
            try { callback(); } catch { /* An observer cannot interrupt discovery. */ }
        }
    }
    return {
        record(event: EventName, details: Details = {}) {
            const now = Date.now();
            const row = sanitize({ ...details, timestamp: new Date(now).toISOString(), event }, now);
            if (!row) return;
            read(now);
            rows.push(row);
            if (rows.length > capacity) rows.shift();
            changed();
        },
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        clear() {
            loaded = true;
            rows = [];
            changed();
        },
        summary() {
            read(Date.now());
            if (!rows.length) return '';
            const header = JSON.stringify({ client: 'web', version: RuntimeInfo.version, mesh: manifest.version });
            return [header, ...rows.map(row => JSON.stringify(row))].join('\n');
        }
    };
}

export const connectionLog = createConnectionLog(() => sessionStorage);
