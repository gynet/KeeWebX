/** Short-lived scheduling hints, isolated to one browser pairing. Never cache
 * metadata, availability decisions, credentials or query results. */
export class LookupPresence {
    private readonly hints = new Map<string, { time: number; status: 'online' | 'cooldown' }>();

    constructor(private readonly now = () => performance.now()) {}

    clear() { this.hints.clear(); }

    connection(key: string) {
        const hint = this.hints.get(key);
        if (hint) {
            const age = this.now() - hint.time;
            if (age >= 0 && age < 10_000) return hint.status;
            this.hints.delete(key);
        }
        return 'unknown';
    }

    answered(key: string) { this.hints.set(key, { time: this.now(), status: 'online' }); }
    silent(key: string) { this.hints.set(key, { time: this.now(), status: 'cooldown' }); }
}

/** Session-only selection. Keys and ordering come from the authenticated directory. */
export class ProviderSelection {
    private directory: readonly string[] = [];
    private choice?: string;
    private successful?: string;
    private fallback?: string;
    private readonly online = new Set<string>();
    private readonly pending = new Set<string>();

    get keys() { return this.directory; }
    get current() {
        if (this.choice) return this.choice;
        if (this.successful && this.online.has(this.successful)) return this.successful;
        return this.online.values().next().value ?? this.fallback;
    }
    get index() { return this.current ? this.directory.indexOf(this.current) : -1; }
    get checking() { return this.pending.size > 0; }
    /** A failed legacy ping cannot exclude a lookup-capable peer. */
    connection(key: string) {
        return this.online.has(key) ? 'online' : 'unknown';
    }
    get ready() {
        const key = this.current;
        return key && !this.pending.has(key) ? key : undefined;
    }
    status(key: string) {
        return this.connection(key) === 'online' ? 'Online' : this.pending.has(key) ? 'Checking…' : 'Unconfirmed';
    }

    refresh(keys: readonly string[], owner: string) {
        this.expire();
        this.directory = [...keys];
        if (this.choice && !keys.includes(this.choice)) this.choice = undefined;
        if (this.successful && !keys.includes(this.successful)) this.successful = undefined;
        this.fallback = keys.includes(owner) ? owner : keys[0];
    }

    choose(index: number) {
        if (Number.isInteger(index) && this.directory[index]) this.choice = this.directory[index];
    }

    filled(key: string) {
        if (this.current !== key) return;
        this.successful = this.fallback = key;
        // An older device may have filled successfully without supporting probes.
        if (this.online.has(key)) this.choice = undefined;
    }

    stopProbes() { this.pending.clear(); }

    expire() {
        this.fallback = this.current;
        this.stopProbes();
        this.online.clear();
    }

    /** Only probe paired keys. No automatic fills or retries, even when a host is unavailable. */
    async check(signal: AbortSignal, probe: (key: string, active: AbortSignal) => Promise<void>,
        render: () => void, timeoutMs = 8000) {
        const queue = [...this.directory];
        if (this.successful) queue.unshift(...queue.splice(queue.indexOf(this.successful), 1));
        this.expire();
        for (const key of queue) this.pending.add(key);
        render();
        const worker = async () => {
            while (queue.length && !signal.aborted) {
                const key = queue.shift()!;
                const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
                try {
                    await probe(key, active);
                    if (!active.aborted) this.online.add(key);
                } catch { /* An old or unreachable peer is unconfirmed, not proof of being offline. */ }
                if (signal.aborted) return;
                this.pending.delete(key);
                render();
            }
        };
        await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, worker));
    }
}
