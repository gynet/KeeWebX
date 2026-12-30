import { check, hash, isDigest, type Identity } from '@keewebx/crypto';
import type { DeviceRoster, RosterPeer } from '@keewebx/mesh';
import type { OfflineEvents, OfflineSend } from '@keewebx/sync/catalog';
import { decodeOffline, encodeOffline, verifyOfflineGrant, type OfflineGrant } from '@keewebx/sync/offline';
import { readCatalogCopy } from './catalog-backup';
import type { Diagnostic } from './diagnostics';
import { storageError } from './errors';
import type { KdbxBackup } from './kdbx-backups';
import { memberBackups } from './member-backup';
import { memberChannel } from './member-channel';
import type { HeadlessStore } from './store';

interface Index {
    read(): OfflineGrant[];
    write(grants: OfflineGrant[]): void;
}

const maxOffers = 128;
const maxRecipients = 64;

function retention(value: unknown) {
    check(Array.isArray(value) && value.length <= maxOffers, 'offline retention');
    const keep = new Map<string, Set<string>>();
    for (const entry of value) {
        check(entry && typeof entry === 'object' && Object.keys(entry).length === 2 &&
            isDigest(entry.sourceId) && !keep.has(entry.sourceId) && Array.isArray(entry.ids) &&
            entry.ids.length <= maxRecipients && entry.ids.every(isDigest), 'offline retention entry');
        keep.set(entry.sourceId, new Set(entry.ids));
    }
    return keep;
}

type Retention = ReturnType<typeof retention>;

function retained(keep: Retention, grant: OfflineGrant) {
    return keep.get(grant.sourceId)?.has(grant.id) === true;
}

// Fixed-width identifiers within one authorized node, network and roster.
function snapshotKey(grant: OfflineGrant) {
    return grant.owner + grant.sourceId + grant.head;
}

function validLimits(grants: OfflineGrant[]) {
    if (grants.length > maxRecipients * maxOffers) return false;
    const recipients = new Map<string, Set<string>>();
    const sources = new Set<string>();
    for (const { owner, sourceId, recipient, id } of grants) {
        const route = owner + sourceId + id;
        if (sources.has(route)) return false;
        sources.add(route);
        const ids = recipients.get(recipient) ?? new Set<string>();
        if (ids.has(id) || ids.size >= maxOffers) return false;
        ids.add(id);
        recipients.set(recipient, ids);
    }
    return true;
}

export function offlineVaults(store: HeadlessStore, local: Identity, index: Index,
    signal: AbortSignal, diagnostic?: Diagnostic, exportCopy?: KdbxBackup) {
    const service = new OfflineVaultService(store, local, index, signal, diagnostic, exportCopy);
    return {
        admitted: service.admitted.bind(service),
        backup: service.backup.bind(service),
        session(peer: string, active: () => boolean, report = diagnostic): OfflineEvents {
            const session = new OfflineSession(service, peer, active, report);
            return {
                ready: session.ready.bind(session),
                message: session.message.bind(session),
                closed: session.closed.bind(session)
            };
        }
    };
}

// One instance per running Mesh, shared by its independent peer sessions.
// The index contains authorizations only. Every transfer rereads SQLite.
class OfflineVaultService {
    private roster?: DeviceRoster;
    private browsers = new Map<string, RosterPeer>();
    private readonly sends = new Map<OfflineGrant, AbortController>();
    private readonly sessions = new Set<OfflineSession>();
    private readonly writing = new Set<{ owner: string; sourceId: string }>();
    private readonly pendingRetention = new Map<string, { session: OfflineSession; keep: Retention }>();
    private changes = Promise.resolve();
    readonly backups: ReturnType<typeof memberBackups>;
    grants: readonly OfflineGrant[] = [];
    loading = false;

    constructor(private readonly store: HeadlessStore, private readonly local: Identity, private readonly index: Index,
        readonly signal: AbortSignal, private readonly diagnostic?: Diagnostic, exportCopy?: KdbxBackup) {
        this.backups = memberBackups(store, local, exportCopy);
    }

    subscribe(session: OfflineSession) {
        this.sessions.add(session);
        session.notify();
    }

    unsubscribe(session: OfflineSession) {
        const { peer } = session;
        if (this.pendingRetention.get(peer)?.session === session) this.pendingRetention.delete(peer);
        this.sessions.delete(session);
    }

    hasBrowser(peer: string) { return this.browsers.has(peer); }

    readonly authorized = (grant: OfflineGrant) => {
        const { signal, local, roster, browsers } = this;
        return !signal.aborted && grant.node === local.publicKey && grant.networkId === roster?.networkId &&
            grant.roster === roster.signature && browsers.has(grant.owner) && browsers.has(grant.recipient);
    };

    readonly revoked = (grant: OfflineGrant) => {
        const controller = this.sends.get(grant) ?? new AbortController();
        this.sends.set(grant, controller);
        return controller.signal;
    };

    private update(next: OfflineGrant[], persist = true) {
        const { signal, index, diagnostic, sends } = this;
        if (signal.aborted) return;
        if (persist) {
            try { index.write(next); }
            catch (error) {
                next = [];
                diagnostic?.('storage.failed', { reason: storageError(error).code });
            }
        }
        const retained = new Set(next);
        for (const [grant, controller] of sends) {
            if (retained.has(grant)) continue;
            controller.abort();
            sends.delete(grant);
        }
        this.grants = next;
        for (const session of this.sessions) session.notify();
    }

    // Keep grant mutations ordered, but never put a recipient's slow read
    // in front of a revocation from another connection.
    private change(work: () => Promise<void>) {
        const result = this.changes.then(work);
        this.changes = result.catch(() => {});
        return result;
    }

    async snapshot(grant: OfflineGrant, current: () => boolean) {
        const { store, local, authorized, diagnostic } = this;
        const owner = this.browsers.get(grant.owner);
        if (!owner || !authorized(grant)) return;
        const guard = () => check(current() && authorized(grant), 'offline access expired');
        try { return await readCatalogCopy(store, local, owner, grant.sourceId, grant.head, guard); }
        catch (error) {
            if (current() && authorized(grant)) diagnostic?.('storage.failed', { reason: storageError(error).code });
        }
    }

    admitted(next: DeviceRoster, devices: readonly RosterPeer[]) {
        const first = !this.roster;
        const changed = this.roster?.signature !== next.signature;
        this.roster = next;
        const members = new Map(next.members.map(member => [member.key, member]));
        this.browsers = new Map();
        if (members.get(this.local.publicKey)?.kind === 'headless') {
            for (const peer of devices) {
                const member = members.get(peer.key);
                if (peer.key === next.ownerKey || (member && member.kind !== 'headless' &&
                    member.admission === peer.admission)) this.browsers.set(peer.key, peer);
            }
        }
        if (!changed) return;
        if (!first) {
            this.loading = false;
            this.pendingRetention.clear();
            return this.update([]);
        }
        // A checkpoint alone never activates cached entitlements. Only
        // restore after the running node received a fresh verified roster.
        this.loading = true;
        return this.change(() => this.restore(next));
    }

    private async restore(roster: DeviceRoster) {
        const { signal, index, diagnostic, pendingRetention } = this;
        const current = () => !signal.aborted && this.roster?.signature === roster.signature;
        let restored: OfflineGrant[] = [];
        let dirty = false;
        try {
            const saved = index.read();
            check(saved.length <= maxOffers * maxRecipients, 'offline index size');
            const readable = new Map<string, boolean>();
            for (const entry of saved) {
                if (!current()) return;
                const grant = await verifyOfflineGrant(entry);
                if (!this.authorized(grant)) continue;
                const source = snapshotKey(grant);
                if (!readable.has(source)) readable.set(source, !!await this.snapshot(grant, current));
                if (readable.get(source)) restored.push(grant);
            }
            restored = restored.filter(grant => {
                const pending = pendingRetention.get(grant.owner);
                return !pending || retained(pending.keep, grant);
            });
            if (!validLimits(restored)) restored = [];
            dirty = saved.length !== restored.length;
        } catch (error) {
            restored = [];
            diagnostic?.('storage.failed', { reason: storageError(error).code });
        }
        if (!current()) return;
        pendingRetention.clear();
        this.loading = false;
        this.update(restored, dirty);
    }

    // Invalidate the previous grant before committing a changed backup.
    // Even identical backup retries must not manufacture fresh permission.
    async backup<T>(owner: string, sourceId: string, bytes: ArrayBuffer, persist: () => Promise<T>) {
        // A request for the old head can race a new write from a second
        // session. Serialize the transition, not the backup itself.
        const writingNow = { owner, sourceId };
        try {
            await this.change(async () => {
                this.writing.add(writingNow);
                if (!this.grants.some(g => g.owner === owner && g.sourceId === sourceId)) return;
                const head = await hash(bytes);
                const keep = this.grants.filter(g => g.owner !== owner || g.sourceId !== sourceId || g.head === head);
                if (keep.length !== this.grants.length) this.update(keep);
            });
            return await persist();
        } finally { this.writing.delete(writingNow); }
    }

    retain(session: OfflineSession, keep: Retention) {
        const { peer } = session;
        if (!this.roster || this.loading) {
            // A browser may send its withdrawals before delivering
            // the first signed roster. Apply them before listing.
            const prior = this.pendingRetention.get(peer)?.keep;
            if (prior) for (const [source, ids] of keep) {
                for (const id of ids) if (!prior.get(source)?.has(id)) ids.delete(id);
            }
            this.pendingRetention.set(peer, { session, keep });
            return;
        }
        return this.change(async () => {
            if (!session.allowed()) return;
            const next = this.grants.filter(g => g.owner !== peer || retained(keep, g));
            if (next.length !== this.grants.length) this.update(next);
        });
    }

    access(session: OfflineSession, sourceId: string, entries: unknown[], editing: boolean) {
        return this.change(() => this.replace(session, sourceId, entries, editing));
    }

    private async replace(session: OfflineSession, sourceId: string, entries: unknown[], editing: boolean) {
        const { peer, allowed } = session;
        const { authorized } = this;
        if (!allowed()) return;
        if (entries.length && [...this.writing].some(w => w.owner === peer && w.sourceId === sourceId)) return;
        let incoming: OfflineGrant[];
        try { incoming = await Promise.all(entries.map(verifyOfflineGrant)); }
        catch { return; } // An invalid grant must not interrupt regular backups.
        const first = incoming[0];
        if (!incoming.every(g => !!g.edits === editing && authorized(g) && g.owner === peer && g.sourceId === sourceId &&
            g.head === first.head) || new Set(incoming.map(g => g.recipient)).size !== incoming.length) return;
        if (first && !await this.snapshot(first, allowed)) return;
        if (!allowed() || incoming.some(g => !authorized(g))) return;
        // A legacy access frame can arrive after its member-access upgrade.
        // Preserve the upgrade only for a duplicate signature. A newly
        // signed ordinary grant or omitted recipient revokes edit access.
        const prior = this.grants.filter(g => g.owner === peer && g.sourceId === sourceId);
        incoming = incoming.map(g => {
            const existing = prior.find(p => p.signature === g.signature && authorized(p));
            return existing && (!editing || existing.edits) ? existing : g;
        });
        if (prior.length === incoming.length && prior.every((grant, i) => grant === incoming[i])) return;
        const rest = this.grants.filter(g => g.owner !== peer || g.sourceId !== sourceId);
        const next = rest.concat(incoming);
        if (validLimits(next)) this.update(next);
    }
}

// Each connection owns its listener, queued listings and editor subscription.
// A replacement for the same peer can start before this session closes.
class OfflineSession {
    private readonly stop = new AbortController();
    private readonly lifetime: AbortSignal;
    private readonly members?: ReturnType<typeof memberChannel>;
    private send?: OfflineSend;
    private previous?: string;
    private listing?: AbortController;
    private watching?: Map<OfflineGrant, { stamp: string; cancel: AbortController }>;

    constructor(private readonly service: OfflineVaultService, readonly peer: string,
        private readonly active: () => boolean, diagnostic?: Diagnostic) {
        this.lifetime = AbortSignal.any([service.signal, this.stop.signal]);
        const { backups, authorized, revoked } = service;
        this.members = backups && memberChannel(backups, {
            peer, lifetime: this.lifetime, active: () => !service.loading && this.allowed(),
            grants: () => service.grants.filter(authorized), revoked, authorized, diagnostic
        });
    }

    private live() {
        const { active } = this;
        return !this.lifetime.aborted && active();
    }

    readonly allowed = () => this.live() && this.service.hasBrowser(this.peer);

    ready(dispatch: OfflineSend) {
        this.send = dispatch;
        this.service.subscribe(this);
    }

    closed() {
        this.stop.abort();
        this.service.unsubscribe(this);
    }

    private notifyEditors(dispatch: OfflineSend, list: OfflineGrant[], catalog: AbortSignal) {
        const { watching: views, service, peer, lifetime } = this;
        if (!views || !this.members?.enabled) return;
        // Only disclose the other editors' public keys for this exact
        // snapshot. An ordinary grant never opens a directory.
        const groups = new Map<string, Set<string>>();
        for (const grant of list) if (grant.edits) groups.set(snapshotKey(grant), new Set());
        if (!groups.size) return;
        for (const grant of service.grants) {
            if (grant.edits && grant.recipient !== peer && service.authorized(grant)) {
                groups.get(snapshotKey(grant))?.add(grant.recipient);
            }
        }
        for (const grant of list) {
            if (!grant.edits) continue;
            const keys = [...groups.get(snapshotKey(grant))!].sort();
            const stamp = keys.join('');
            const prior = views.get(grant);
            if (prior?.stamp === stamp) continue;
            prior?.cancel.abort();
            const cancel = new AbortController();
            views.set(grant, { stamp, cancel });
            const sending = AbortSignal.any([lifetime, catalog, cancel.signal, service.revoked(grant)]);
            void dispatch(['member-peers', grant.id, grant.signature], encodeOffline(keys), sending).catch(() => {
                if (!sending.aborted) views.delete(grant);
            });
        }
    }

    notify() {
        const { send, service, peer } = this;
        if (!send || service.loading || !this.allowed()) return;
        void this.members?.ready();
        const list = service.grants.filter(g => g.recipient === peer && service.authorized(g));
        const stamp = list.map(g => g.signature + (g.edits ?? '')).join('');
        if (this.listing && this.previous === stamp) return this.notifyEditors(send, list, this.listing.signal);
        this.previous = stamp;
        this.listing?.abort();
        this.watching?.clear();
        this.listing = new AbortController();
        const sending = AbortSignal.any([this.lifetime, this.listing.signal]);
        // Old browsers reject any unknown fields in the ordinary list.
        // The extra signature is disclosed only to negotiated readers.
        const ordinary = list.map(({ edits, ...grant }) => grant);
        void send(['list'], encodeOffline(ordinary), sending).catch(() => {
            if (!sending.aborted) this.previous = undefined;
        });
        // The authenticated session queues frames in order. Superseding
        // this list also cancels any directory still queued behind it.
        this.notifyEditors(send, list, this.listing.signal);
    }

    private async get(id: string, head: string) {
        const { service, peer, lifetime, allowed } = this;
        if (!this.send || !allowed()) return;
        const grant = service.grants.find(g => g.recipient === peer && g.id === id && g.head === head);
        if (grant && service.authorized(grant)) {
            const sending = AbortSignal.any([lifetime, service.revoked(grant)]);
            const bytes = await service.snapshot(grant, () => !sending.aborted && allowed());
            const { send } = this;
            if (bytes && !sending.aborted && allowed()) return send(['data', id, head], bytes, sending);
        }
        const { send } = this;
        if (allowed()) await send(['gone', id], undefined, lifetime);
    }

    async message(fields: string[], bytes?: ArrayBuffer) {
        const { send, service, members } = this;
        if (!send || !this.live()) return;
        const [kind, id, head] = fields;
        if (kind === 'member-watch') {
            if (!this.watching && members?.enabled && fields.length === 1 && !bytes) {
                this.watching = new Map();
                this.notify();
            }
            return;
        }
        const editing = kind === 'member-access';
        if (editing && !members?.enabled) return;
        if (!editing && kind?.startsWith('member-')) return members?.message(send, fields, bytes);
        if (kind === 'get' && fields.length === 3 && isDigest(id) && isDigest(head) && !bytes) {
            return this.get(id, head);
        }
        if (kind === 'retain' && fields.length === 1) {
            return service.retain(this, retention(decodeOffline(bytes)));
        }
        if ((kind === 'access' || editing) && fields.length === 2 && isDigest(id) && this.allowed()) {
            const entries = decodeOffline(bytes);
            check(Array.isArray(entries) && entries.length <= maxRecipients, 'offline grants');
            return service.access(this, id, entries, editing);
        }
    }
}
