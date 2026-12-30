import type { SyncDependencyState } from 'app/extension-host/dependency-contract';

const readTimeout = 5000;
const inactive = Object.freeze({ enabled: false, joined: false });
const detached = Object.freeze({ enabled: true, joined: false });
const unavailable = Object.freeze({ ...detached, unavailable: true });
const checking = Object.freeze({ ...detached, checking: true });

/** A profile generation can be observed by multiple consumers. It conveys
 * readiness only. Peers, keys, network settings and vault grants stay private.
 */
export class MeshDependency {
    private readonly observers = new Set<() => void>();
    private lease?: AbortController;
    private state: SyncDependencyState = inactive;
    private generation = 0;
    private timeout?: ReturnType<typeof setTimeout>;

    constructor(private readonly enabled: () => boolean, private readonly joined: () => Promise<boolean>) {}

    read(): SyncDependencyState {
        if (!this.enabled()) return inactive;
        return this.state.enabled ? this.state : checking;
    }

    subscribe(observer: () => void) {
        this.observers.add(observer);
        if (this.observers.size === 1 || this.state.unavailable) this.refresh();
        else observer();
        return () => {
            this.observers.delete(observer);
            if (!this.observers.size) this.refresh();
        };
    }

    retryUnavailable() {
        if (this.state.unavailable) this.refresh();
    }

    /** Called on permission or profile changes, never on heartbeat or presence updates. */
    refresh() {
        const generation = ++this.generation;
        const previous = this.lease;
        this.lease = undefined;
        clearTimeout(this.timeout);
        this.state = this.observers.size && this.enabled() ? checking : inactive;
        // Reentrant observers must never see the old generation as available.
        previous?.abort();
        this.notify();
        if (this.state !== checking || generation !== this.generation) return;
        const start = Date.now();
        const finish = (joined?: boolean) => {
            if (this.state !== checking || generation !== this.generation) return;
            clearTimeout(this.timeout);
            // After suspension an overdue IndexedDB result can precede its timer.
            const elapsed = Date.now() - start;
            if (!this.enabled()) this.state = inactive;
            else if (typeof joined !== 'boolean' || elapsed < 0 || elapsed >= readTimeout) this.state = unavailable;
            else if (joined) {
                this.lease = new AbortController();
                this.state = Object.freeze({ enabled: true, joined: true, signal: this.lease.signal });
            } else this.state = detached;
            this.notify();
        };
        this.timeout = setTimeout(() => finish(), readTimeout);
        // Setup and roster notifications can occur in the same commit.
        void Promise.resolve().then(() => {
            if (generation === this.generation && this.enabled()) return this.joined();
        }).then(finish, () => finish());
    }

    private notify() {
        // Subscriber failure cannot interrupt a lock or network exit.
        for (const observer of this.observers) {
            try { observer(); } catch { console.error('Mesh dependency observer failed'); }
        }
    }
}
