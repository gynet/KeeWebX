interface Store {
    getValue(key: string): Promise<unknown>;
    setValue(key: string, value: unknown): Promise<void>;
    deleteValue(key: string): Promise<void>;
}

// Private to the script manager. No site, ticket or authorization is stored here.
const slot = 'kwx-picker-open';
const pulse = (owner: string) => 'kwx-picker-pulse-' + owner;
const ttl = 8000;
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 60));

function fresh(value: unknown): value is number {
    const now = Date.now();
    return typeof value === 'number' && value > now && value <= now + ttl;
}

async function readSlot(store: Store) {
    const owner = await store.getValue(slot);
    if (typeof owner !== 'string' || !/^[a-f0-9-]{36}$/.test(owner)) return { busy: fresh(owner) }; // Older numeric hint.
    return { owner, busy: fresh(await store.getValue(pulse(owner))) };
}

/** Suppress duplicate windows before launch. GM writes are not atomic across
 * tabs, so the trusted picker must still acquire its own exclusive Web Lock. */
export class LauncherLease {
    private timer?: ReturnType<typeof setInterval>;
    private stopped = false;

    private constructor(private readonly store: Store, readonly owner: string, private readonly deadline: number) {}

    static async claim(store: Store, signal: AbortSignal, deadline: number) {
        if (signal.aborted) return;
        // A just-closed window may still have a release in transit.
        if ((await readSlot(store)).busy) {
            await settle();
            if ((await readSlot(store)).busy) return;
        }
        if (signal.aborted || Date.now() >= deadline) return;
        const lease = new LauncherLease(store, crypto.randomUUID(), deadline);
        signal.addEventListener('abort', lease.release, { once: true });
        try {
            await lease.write();
            const prior = await readSlot(store);
            if (prior.busy || signal.aborted) return;
            await store.setValue(slot, lease.owner);
            // Violentmonkey broadcasts writes to each tab's local cache.
            // Give simultaneous contenders a turn before consuming activation.
            await settle();
            if (!await lease.current() || signal.aborted) return;
            if (prior.owner) void store.deleteValue(pulse(prior.owner)).catch(() => {});
            lease.watch();
            return lease;
        } finally {
            if (lease.timer === undefined) lease.release();
        }
    }

    // The opener may be throttled once Firefox moves focus to the picker.
    static follow(store: Store, owner: string, deadline: number) {
        const lease = new LauncherLease(store, owner, deadline);
        lease.watch();
        return lease.release;
    }

    private async write() {
        await this.store.setValue(pulse(this.owner), Math.min(this.deadline, Date.now() + ttl));
        if (this.stopped) this.release();
    }

    async current() {
        return !this.stopped && Date.now() < this.deadline && await this.store.getValue(slot) === this.owner &&
            fresh(await this.store.getValue(pulse(this.owner)));
    }

    private watch() {
        this.timer = setInterval(() => {
            void this.current().then(active => {
                // A suspended tab can wake with stale values. Never let a
                // stale read clear the live picker's newer heartbeat.
                if (!active || this.stopped) return clearInterval(this.timer);
                return this.write();
            }).catch(() => clearInterval(this.timer));
        }, ttl / 3);
    }

    // A late release can only delete this owner's pulse, never its successor.
    private readonly release = () => {
        this.stopped = true;
        clearInterval(this.timer);
        void this.store.deleteValue(pulse(this.owner)).catch(() => {});
    };
}
