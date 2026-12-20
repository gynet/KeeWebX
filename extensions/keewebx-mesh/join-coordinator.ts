import { check } from '@keewebx/crypto';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { selfName } from './device-name';
import { deviceIdentity } from './store';
import { runJoinChannel } from './join-channel';
import type { JoinEntry } from './join-request';
import { admitApplicant, cancelJoin, decideJoin, deliveredJoin, readJoinEntries, receiveDecision, watchJoinRequests } from './join-store';

interface Host {
    transport(): PairTransport;
    enabled(): boolean;
    connected(key: string): boolean;
    network(): Network;
    changed(): void;
    broadcast(): void;
    installed(key: string): void;
}

function needsContact({ role, status }: JoinEntry) {
    if (role === 'applicant') return status === 'pending';
    return role === 'owner' && (status === 'approved' || status === 'declined' || status === 'admitted');
}

// Device setup and a pending request have different lifetimes. The initial
// comparison ends with a durable request. Only the owner and the applicant
// subsequently rendezvous, even when the inviting member goes offline.
export class JoinCoordinator {
    private generation = 0;
    private reading = 0;
    private loading = false;
    private active = new Map<string, AbortController>();
    private retry = new Map<string, number>();
    private nextRead = 0;
    entries: readonly JoinEntry[] = [];
    ready = false;
    failed = false;

    constructor(private host: Host) {}

    watch() {
        return watchJoinRequests(() => {
            this.host.broadcast();
            void this.reload();
        });
    }

    reset() {
        this.generation++;
        this.reading++;
        this.loading = this.ready = this.failed = false;
        this.entries = [];
        this.nextRead = 0;
        this.retry.clear();
        for (const controller of this.active.values()) controller.abort();
        this.active.clear();
    }

    private lease() {
        const generation = this.generation;
        return () => this.host.enabled() && generation === this.generation;
    }

    async reload() {
        if (!this.host.enabled()) return;
        const id = ++this.reading;
        this.loading = true;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            // A backgrounded browser can leave an IndexedDB read pending.
            // Bound the caller's wait as well as the visible loading state.
            const entries = await Promise.race([
                readJoinEntries(),
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => reject(Error('request read timeout')), 5000);
                })
            ]);
            if (this.reading !== id) return;
            this.entries = entries;
            this.failed = false;
            this.ready = true;
            this.nextRead = Math.min(...entries.map(entry => entry.request.expiresAt), Date.now() + 60_000);
            const pending = new Set(entries.map(entry => entry.request.secret));
            for (const key of this.retry.keys()) if (!pending.has(key)) this.retry.delete(key);
        } catch {
            if (this.reading !== id) return;
            this.failed = true;
            this.nextRead = Date.now() + 5000;
        } finally {
            clearTimeout(timeout);
            if (this.reading === id) {
                this.loading = false;
                this.host.changed();
            }
        }
    }

    async decide(entry: JoinEntry, approve: boolean) {
        const current = this.lease();
        await decideJoin(entry, approve, current);
        if (!current()) return;
        await this.reload();
        if (current()) this.tick();
    }

    async cancel(entry: JoinEntry) {
        const current = this.lease();
        const attempt = this.active.get(entry.request.secret);
        await cancelJoin(entry, current);
        if (!current()) return;
        attempt?.abort();
        await this.reload();
    }

    tick() {
        if (!this.host.enabled() || this.loading || document.hidden) return;
        const now = Date.now();
        if (this.nextRead <= now) {
            void this.reload();
            return;
        }
        if (!this.ready || this.failed || navigator.onLine === false) return;
        // Keep room for ordinary sync sessions even after a long absence.
        for (const entry of this.entries) {
            if (this.active.size >= 2) break;
            const { secret } = entry.request;
            if (!needsContact(entry) || this.active.has(secret) || (this.retry.get(secret) ?? 0) > now) continue;
            const controller = new AbortController();
            this.active.set(secret, controller);
            void this.contact(entry, controller);
        }
    }

    private async contact(entry: JoinEntry, controller: AbortController) {
        const { request, role, status } = entry;
        const { secret, applicantKey, ownerKey } = request;
        const live = this.lease();
        const current = () => live() && !controller.signal.aborted;
        try {
            if (status === 'admitted' && this.host.connected(applicantKey)) {
                // The authenticated member session also proves delivery if
                // the final receipt was lost while the applicant reloaded.
                await deliveredJoin(entry, current);
                return;
            }
            const identity = await deviceIdentity();
            check(current(), 'stale session');
            await runJoinChannel({
                request, identity, transport: this.host.transport(), network: this.host.network(),
                name: selfName(), current, signal: controller.signal,
                owner: role === 'owner' ? {
                    approve: status !== 'declined',
                    commit: async () => {
                        const link = await admitApplicant(entry, current);
                        if (current() && status !== 'admitted') this.host.installed(applicantKey);
                        return link;
                    }
                } : undefined,
                receive: role === 'applicant' ? async result => {
                    await receiveDecision(entry, result, current);
                    if (result && current()) this.host.installed(ownerKey);
                } : undefined
            });
            if (current() && role === 'owner') await deliveredJoin(entry, current);
        } catch {
            // The persisted request remains pending. Never show an online
            // member until the ordinary device heartbeat has completed.
            if (current()) this.retry.set(secret, Date.now() + 5000);
        } finally {
            if (this.active.get(secret) === controller) this.active.delete(secret);
        }
    }
}
