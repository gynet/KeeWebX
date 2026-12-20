import type { Device } from './store';

type Write = (edit: (devices: Device[]) => boolean) => Promise<void>;
interface Sighting { secret: string; at: number }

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
        if (sample?.secret !== device.secret || !valid(sample.at)) return stored;
        return Math.max(stored ?? 0, sample.at);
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

    observe(device: Device, at: number) {
        const previous = this.get(device);
        if (!valid(at) || at <= (previous ?? 0)) return;
        const first = this.latest.get(device.key)?.secret !== device.secret;
        const sample = { secret: device.secret, at };
        this.latest.set(device.key, sample);
        this.pending.set(device.key, sample);
        // Only the device list displays this minute-resolution timestamp.
        if (previous === undefined || Math.floor(previous / 60_000) !== Math.floor(at / 60_000)) {
            for (const listener of this.listeners) listener();
        }
        // Persist the first contact promptly. Batch ongoing observations
        // across all peers and flush the final sample on disconnect.
        if (this.scheduled || (!first && this.lastWrite !== undefined &&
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
                if (!sample || sample.secret !== device.secret || this.latest.get(device.key)?.secret !== sample.secret ||
                    (valid(device.lastSeen) && device.lastSeen >= sample.at)) continue;
                device.lastSeen = sample.at;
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
