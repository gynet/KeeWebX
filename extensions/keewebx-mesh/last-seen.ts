import { connectionCacheMs, type ConnectionPath, type PathHint } from './connection-cache';
import { sameLink } from './device-groups';
import type { Device } from './store';

type Write = (edit: (devices: Device[]) => boolean) => Promise<void>;
interface Sighting extends Pick<Device, 'key' | 'secret' | 'admission' | 'networkId' | 'ownerKey'> {
    at: number;
    hint?: PathHint;
}
const matches = (sample: Sighting | undefined, device: Device): sample is Sighting =>
    !!sample && sameLink(sample, device);

const writeInterval = 60_000;
const valid = (at: number | undefined): at is number =>
    at !== undefined && Number.isSafeInteger(at) && at > 0 && at <= Date.now();

// Each timestamp belongs to one pairing. Keeping it on the device record
// makes removal and replacement atomic with deleting its old timestamp.
export class LastSeen {
    private latest = new Map<string, Sighting>();
    private pending = new Map<string, Sighting>();
    private scheduled = false;
    private lastWrite?: number;
    private listeners = new Set<() => void>();

    constructor(private readonly write: Write) {}

    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    get(device: Device): number | undefined {
        const sample = this.latest.get(device.key);
        const stored = valid(device.lastSeen) ? device.lastSeen : undefined;
        if (!matches(sample, device) || !valid(sample.at)) return stored;
        return Math.max(stored ?? 0, sample.at);
    }

    recent(device: Device, after: number): PathHint | undefined {
        const sample = this.latest.get(device.key);
        const last = this.get(device);
        const hint = matches(sample, device) && sample.at === last ? sample.hint : device.lastConnection;
        if (last && hint && (hint.path === 'direct' || hint.path === 'relay') &&
            valid(hint.at) && hint.at >= last && hint.at > after && Date.now() - hint.at < connectionCacheMs) return hint;
    }

    // A page can reload long after its last heartbeat. Remember the live
    // session's path on hide without changing the time of the last reply.
    park(device: Device, after = 0) {
        const sample = this.latest.get(device.key);
        if (!matches(sample, device) || !sample.hint || sample.at <= after || !valid(sample.at)) return;
        const saved = { ...sample, hint: { path: sample.hint.path, at: Date.now() } };
        this.latest.set(device.key, saved);
        this.pending.set(device.key, saved);
    }

    forget(key?: string) {
        if (key === undefined) {
            this.latest.clear();
            this.pending.clear();
        } else {
            this.latest.delete(key);
            this.pending.delete(key);
        }
    }

    observe(device: Device, at: number, path?: ConnectionPath) {
        const previous = this.get(device);
        if (!valid(at) || at <= (previous ?? 0)) return;
        const prior = this.latest.get(device.key);
        const first = !matches(prior, device);
        const pathChanged = prior?.hint?.path !== path;
        const { key, secret, admission, networkId, ownerKey } = device;
        const sample = { key, secret, admission, networkId, ownerKey, at, hint: path && { path, at } };
        this.latest.set(device.key, sample);
        this.pending.set(device.key, sample);
        // Only the device list displays this minute-resolution timestamp.
        if (pathChanged || previous === undefined || Math.floor(previous / 60_000) !== Math.floor(at / 60_000)) {
            for (const listener of this.listeners) listener();
        }
        // Persist the first contact promptly. Batch ongoing observations
        // across all peers and flush the final sample on disconnect.
        if (this.scheduled || (!first && !pathChanged && this.lastWrite !== undefined &&
            at >= this.lastWrite && at - this.lastWrite < writeInterval)) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            this.flush();
        });
    }

    flush() {
        if (!this.pending.size) return;
        const batch = this.pending;
        this.pending = new Map();
        this.lastWrite = Date.now();
        void this.write(devices => {
            let changed = false;
            for (const device of devices) {
                const sample = batch.get(device.key);
                // Check the actual pairing again inside the write transaction.
                // Another tab may have replaced it or observed a newer reply.
                if (!matches(sample, device) || this.latest.get(device.key) !== sample ||
                    (valid(device.lastSeen) && (device.lastSeen > sample.at ||
                        (device.lastSeen === sample.at && (!sample.hint || (device.lastConnection?.at ?? 0) >= sample.hint.at))))) continue;
                device.lastSeen = sample.at;
                if (sample.hint) device.lastConnection = sample.hint;
                else delete device.lastConnection;
                changed = true;
            }
            return changed;
        }).catch(() => {
            // A cache failure must not end a working session or lose a later
            // reply. Retry on the next normal batch or disconnect.
            for (const [key, sample] of batch) {
                if (this.latest.get(key) === sample) this.pending.set(key, sample);
            }
        });
    }
}
