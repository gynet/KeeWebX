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

function retained(keep: ReturnType<typeof retention>, grant: OfflineGrant) {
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

// One instance per running Mesh, shared by its independent peer sessions.
// The index contains authorizations only. Every transfer rereads SQLite.
export function offlineVaults(store: HeadlessStore, local: Identity, index: Index,
    signal: AbortSignal, diagnostic?: Diagnostic, exportCopy?: KdbxBackup) {
    const backups = memberBackups(store, local, exportCopy);
    let roster: DeviceRoster | undefined;
    let browsers = new Map<string, RosterPeer>();
    let grants: OfflineGrant[] = [];
    const sends = new Map<OfflineGrant, AbortController>();
    const listeners = new Set<() => void>();
    const writing = new Set<{ owner: string; sourceId: string }>();
    const pendingRetention = new Map<string, ReturnType<typeof retention>>();
    let loading = false;
    let changes = Promise.resolve();

    function authorized(grant: OfflineGrant) {
        return !signal.aborted && grant.node === local.publicKey && grant.networkId === roster?.networkId &&
            grant.roster === roster.signature && browsers.has(grant.owner) && browsers.has(grant.recipient);
    }

    function update(next: OfflineGrant[], persist = true) {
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
        grants = next;
        for (const notify of listeners) notify();
    }

    // Keep grant mutations ordered, but never put a recipient's slow read
    // in front of a revocation from another connection.
    function change(work: () => Promise<void>) {
        const result = changes.then(work);
        changes = result.catch(() => {});
        return result;
    }

    async function snapshot(grant: OfflineGrant, current: () => boolean) {
        const owner = browsers.get(grant.owner);
        if (!owner || !authorized(grant)) return;
        const guard = () => check(current() && authorized(grant), 'offline access expired');
        try { return await readCatalogCopy(store, local, owner, grant.sourceId, grant.head, guard); }
        catch (error) {
            if (current() && authorized(grant)) diagnostic?.('storage.failed', { reason: storageError(error).code });
        }
    }

    function admitted(next: DeviceRoster, devices: readonly RosterPeer[]) {
        const first = !roster;
        const changed = roster?.signature !== next.signature;
        roster = next;
        const members = new Map(next.members.map(member => [member.key, member]));
        browsers = new Map();
        if (members.get(local.publicKey)?.kind === 'headless') {
            for (const peer of devices) {
                const member = members.get(peer.key);
                if (peer.key === next.ownerKey || (member && member.kind !== 'headless' &&
                    member.admission === peer.admission)) browsers.set(peer.key, peer);
            }
        }
        if (!changed) return;
        if (!first) {
            loading = false;
            pendingRetention.clear();
            return update([]);
        }
        // A checkpoint alone never activates cached entitlements. Only
        // restore after the running node received a fresh verified roster.
        loading = true;
        return change(async () => {
            const current = () => !signal.aborted && roster?.signature === next.signature;
            let restored: OfflineGrant[] = [];
            let dirty = false;
            try {
                const saved = index.read();
                check(saved.length <= maxOffers * maxRecipients, 'offline index size');
                const readable = new Map<string, boolean>();
                for (const entry of saved) {
                    if (!current()) return;
                    const grant = await verifyOfflineGrant(entry);
                    if (!authorized(grant)) continue;
                    const source = snapshotKey(grant);
                    if (!readable.has(source)) readable.set(source, !!await snapshot(grant, current));
                    if (readable.get(source)) restored.push(grant);
                }
                restored = restored.filter(grant => {
                    const keep = pendingRetention.get(grant.owner);
                    return !keep || retained(keep, grant);
                });
                if (!validLimits(restored)) restored = [];
                dirty = saved.length !== restored.length;
            } catch (error) {
                restored = [];
                diagnostic?.('storage.failed', { reason: storageError(error).code });
            }
            if (!current()) return;
            pendingRetention.clear();
            loading = false;
            update(restored, dirty);
        });
    }

    // Invalidate the previous grant before committing a changed backup.
    // Even identical backup retries must not manufacture fresh permission.
    async function backup<T>(owner: string, sourceId: string, bytes: ArrayBuffer, persist: () => Promise<T>) {
        // A request for the old head can race a new write from a second
        // session. Serialize the transition, not the backup itself.
        const writingNow = { owner, sourceId };
        try {
            await change(async () => {
                writing.add(writingNow);
                if (!grants.some(g => g.owner === owner && g.sourceId === sourceId)) return;
                const head = await hash(bytes);
                const keep = grants.filter(g => g.owner !== owner || g.sourceId !== sourceId || g.head === head);
                if (keep.length !== grants.length) update(keep);
            });
            return await persist();
        } finally { writing.delete(writingNow); }
    }

    function revoked(grant: OfflineGrant) {
        const controller = sends.get(grant) ?? new AbortController();
        sends.set(grant, controller);
        return controller.signal;
    }

    function session(peer: string, active: () => boolean, report = diagnostic): OfflineEvents {
        const closed = new AbortController();
        const lifetime = AbortSignal.any([signal, closed.signal]);
        const live = () => !lifetime.aborted && active();
        const allowed = () => live() && browsers.has(peer);
        const members = backups && memberChannel(backups, {
            peer, lifetime, active: () => !loading && allowed(), grants: () => grants.filter(authorized),
            revoked, authorized, diagnostic: report
        });
        let send: OfflineSend | undefined;
        let previous: string | undefined;
        let listing: AbortController | undefined;
        let retain: ReturnType<typeof retention> | undefined;
        let watching: Map<OfflineGrant, { stamp: string; cancel: AbortController }> | undefined;

        function notifyEditors(dispatch: OfflineSend, list: OfflineGrant[], catalog: AbortSignal) {
            if (!watching || !members?.enabled) return;
            // Only disclose the other editors' public keys for this exact
            // snapshot. An ordinary grant never opens a directory.
            const views = watching;
            const groups = new Map<string, Set<string>>();
            for (const grant of list) if (grant.edits) groups.set(snapshotKey(grant), new Set());
            if (!groups.size) return;
            for (const grant of grants) {
                if (grant.edits && grant.recipient !== peer && authorized(grant)) {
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
                const sending = AbortSignal.any([lifetime, catalog, cancel.signal, revoked(grant)]);
                void dispatch(['member-peers', grant.id, grant.signature], encodeOffline(keys), sending).catch(() => {
                    if (!sending.aborted) views.delete(grant);
                });
            }
        }

        function notify() {
            if (!send || loading || !allowed()) return;
            void members?.ready();
            const list = grants.filter(g => g.recipient === peer && authorized(g));
            const stamp = list.map(g => g.signature + (g.edits ?? '')).join('');
            if (listing && previous === stamp) return notifyEditors(send, list, listing.signal);
            previous = stamp;
            listing?.abort();
            watching?.clear();
            listing = new AbortController();
            const sending = AbortSignal.any([lifetime, listing.signal]);
            // Old browsers reject any unknown fields in the ordinary list.
            // The extra signature is disclosed only to negotiated readers.
            const ordinary = list.map(({ edits, ...grant }) => grant);
            void send(['list'], encodeOffline(ordinary), sending).catch(() => {
                if (!sending.aborted) previous = undefined;
            });
            // The authenticated session queues frames in order. Superseding
            // this list also cancels any directory still queued behind it.
            notifyEditors(send, list, listing.signal);
        }

        async function get(id: string, head: string) {
            if (!send || !allowed()) return;
            const grant = grants.find(g => g.recipient === peer && g.id === id && g.head === head);
            if (grant && authorized(grant)) {
                const sending = AbortSignal.any([lifetime, revoked(grant)]);
                const bytes = await snapshot(grant, () => !sending.aborted && allowed());
                if (bytes && !sending.aborted && allowed()) return send(['data', id, head], bytes, sending);
            }
            if (allowed()) await send(['gone', id], undefined, lifetime);
        }

        async function replace(sourceId: string, entries: unknown[], editing: boolean) {
            if (!allowed()) return;
            if (entries.length && [...writing].some(w => w.owner === peer && w.sourceId === sourceId)) return;
            let incoming: OfflineGrant[];
            try { incoming = await Promise.all(entries.map(verifyOfflineGrant)); }
            catch { return; } // An invalid grant must not interrupt regular backups.
            const first = incoming[0];
            if (!incoming.every(g => !!g.edits === editing && authorized(g) && g.owner === peer && g.sourceId === sourceId &&
                g.head === first.head) || new Set(incoming.map(g => g.recipient)).size !== incoming.length) return;
            if (first && !await snapshot(first, allowed)) return;
            if (!allowed() || incoming.some(g => !authorized(g))) return;
            // A legacy access frame can arrive after its member-access upgrade.
            // Preserve the upgrade only for a duplicate signature. A newly
            // signed ordinary grant or omitted recipient revokes edit access.
            const prior = grants.filter(g => g.owner === peer && g.sourceId === sourceId);
            incoming = incoming.map(g => {
                const existing = prior.find(p => p.signature === g.signature && authorized(p));
                return existing && (!editing || existing.edits) ? existing : g;
            });
            if (prior.length === incoming.length && prior.every((grant, i) => grant === incoming[i])) return;
            const rest = grants.filter(g => g.owner !== peer || g.sourceId !== sourceId);
            const next = rest.concat(incoming);
            if (validLimits(next)) update(next);
        }

        return {
            ready(dispatch) {
                send = dispatch;
                listeners.add(notify);
                notify();
            },
            async message(fields, bytes) {
                if (!send || !live()) return;
                const [kind, id, head] = fields;
                if (kind === 'member-watch') {
                    if (!watching && members?.enabled && fields.length === 1 && !bytes) {
                        watching = new Map();
                        notify();
                    }
                    return;
                }
                const editing = kind === 'member-access';
                if (editing && !members?.enabled) return;
                if (!editing && kind?.startsWith('member-')) return members?.message(send, fields, bytes);
                if (kind === 'get' && fields.length === 3 && isDigest(id) && isDigest(head) && !bytes) {
                    return get(id, head);
                }
                if (kind === 'retain' && fields.length === 1) {
                    const keep = retention(decodeOffline(bytes));
                    if (!roster || loading) {
                        // A browser may send its withdrawals before delivering
                        // the first signed roster. Apply them before listing.
                        const prior = pendingRetention.get(peer);
                        if (prior) for (const [source, ids] of keep) {
                            for (const id of ids) if (!prior.get(source)?.has(id)) ids.delete(id);
                        }
                        retain = keep;
                        pendingRetention.set(peer, keep);
                        return;
                    }
                    return change(async () => {
                        if (!allowed()) return;
                        const next = grants.filter(g => g.owner !== peer || retained(keep, g));
                        if (next.length !== grants.length) update(next);
                    });
                }
                if ((kind === 'access' || editing) && fields.length === 2 && isDigest(id) && allowed()) {
                    const entries = decodeOffline(bytes);
                    check(Array.isArray(entries) && entries.length <= maxRecipients, 'offline grants');
                    return change(() => replace(id, entries, editing));
                }
            },
            closed() {
                closed.abort();
                if (pendingRetention.get(peer) === retain) pendingRetention.delete(peer);
                listeners.delete(notify);
            }
        };
    }

    return { admitted, backup, session };
}
