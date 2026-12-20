import { isDigest } from '@keewebx/crypto';
import type { OfflineSend } from '@keewebx/sync/catalog';
import { encodeOffline, type MemberEdit, type OfflineGrant } from '@keewebx/sync/offline';
import type { Diagnostic } from './diagnostics';
import { StorageError, storageError } from './errors';
import type { memberBackups } from './member-backup';

type Backups = NonNullable<ReturnType<typeof memberBackups>>;
interface Channel {
    peer: string;
    lifetime: AbortSignal;
    active(): boolean;
    authorized(grant: OfflineGrant): boolean;
    grants(): OfflineGrant[];
    revoked(grant: OfflineGrant): AbortSignal;
    diagnostic?: Diagnostic;
}

// This is an optional extension of an authenticated offline session. Older
// browsers send no hello, and must never receive a new frame type.
export function memberChannel(backups: Backups, context: Channel) {
    const { peer, lifetime, diagnostic } = context;
    let send: OfflineSend | undefined;
    let enabled = false;

    function lease(grants: OfflineGrant[]) {
        const signal = AbortSignal.any([lifetime, ...grants.map(context.revoked)]);
        function current() {
            if (signal.aborted || !context.active() || !grants.every(context.authorized)) {
                throw new StorageError('access-denied');
            }
        }
        return { signal, current };
    }

    async function ready() {
        if (!send || enabled || !context.active()) return;
        enabled = true;
        try { await send(['member-ready'], undefined, lifetime); }
        catch { enabled = false; }
    }

    function editors(grant: OfflineGrant) {
        return context.grants().filter(g => g.edits && g.owner === grant.owner && g.node === grant.node &&
            g.networkId === grant.networkId && g.roster === grant.roster &&
            g.sourceId === grant.sourceId && g.head === grant.head);
    }

    async function shared(dispatch: OfflineSend, id: string, head?: string) {
        const grant = context.grants().find(g => g.recipient === peer && g.id === id && g.edits);
        if (grant) {
            try {
                const tip = backups.shared(grant, editors(grant));
                const { current, signal } = lease(tip ? [grant, tip.author] : [grant]);
                if (tip?.repair) await tip.repair(current);
                current();
                if (head === undefined) {
                    const reply = tip ? { grant, author: tip.author, edit: tip.edit } : { grant };
                    return dispatch(['member-tip', id], encodeOffline(reply), signal);
                }
                if (tip && head === tip.edit.head) {
                    const bytes = await tip.read(current);
                    current();
                    if (bytes) return dispatch(['member-copy', id, head], bytes, signal);
                }
            } catch (error) {
                diagnostic?.('member.failed', { reason: storageError(error).code });
            }
        }
        if (context.active()) {
            const gone = head === undefined ? ['member-gone', id] : ['member-gone', id, head];
            await dispatch(gone, undefined, lifetime);
        }
    }

    async function upload(dispatch: OfflineSend, id: string, edit: MemberEdit, bytes?: ArrayBuffer) {
        const start = performance.now();
        const grant = context.grants().find(g => g.recipient === peer && g.id === id);
        if (grant && bytes) {
            const authors = grant.edits ? editors(grant) : [];
            // A grant change can affect which shared base is current even
            // when the uploader remains authorized for their own branch.
            const { current, signal } = lease(grant.edits ? authors : [grant]);
            try {
                const result = await backups.save(grant, edit, bytes, current, authors);
                current();
                diagnostic?.(result === 'saved' ? 'member.saved' : 'member.unchanged', { durationMs: performance.now() - start });
                return dispatch(['member-stored', id, edit.head], undefined, signal);
            } catch (error) {
                diagnostic?.('member.failed', { reason: storageError(error).code, durationMs: performance.now() - start });
            }
        }
        if (context.active()) await dispatch(['member-failed', id, edit.head], undefined, lifetime);
    }

    // Never accept the recipient's knowledge of an offer ID as authority to
    // fetch a branch. Only the issuer of this source's current grant can.
    function issued(sourceId: string) {
        return context.grants().filter(g => g.owner === peer && g.sourceId === sourceId);
    }

    async function poll(dispatch: OfflineSend, sourceId: string) {
        const grants = issued(sourceId);
        const { current, signal } = lease(grants);
        const entries: { ordinal: number; edit: MemberEdit & { id: string } }[] = [];
        // Verify one snapshot at a time. Never retain all vault payloads in memory.
        for (const grant of grants) {
            try {
                const pending = await backups.pending(grant, current);
                if (pending) entries.push({ ordinal: pending.ordinal, edit: pending.edit });
            } catch (error) {
                if (signal.aborted || !context.active()) break;
                diagnostic?.('member.failed', { reason: storageError(error).code });
            }
        }
        if (!signal.aborted && context.active() && grants.every(context.authorized)) {
            const ordered = entries.sort((a, b) => a.ordinal - b.ordinal).map(entry => entry.edit);
            await dispatch(['member-list', sourceId], encodeOffline(ordered), signal);
        } else if (context.active()) {
            // A concurrent authorization change invalidated the whole batch.
            await dispatch(['member-list', sourceId], encodeOffline([]), lifetime);
        }
    }

    async function collect(dispatch: OfflineSend, sourceId: string, id: string, head: string,
        applied: boolean, ownerResult?: string) {
        const grant = issued(sourceId).find(g => g.id === id);
        if (grant) {
            const { current, signal } = lease([grant]);
            try {
                const pending = await backups.pending(grant, current, head);
                current();
                if (pending) {
                    if (!applied) return dispatch(['member-data', sourceId, id, head], pending.bytes, signal);
                    pending.acknowledge(ownerResult);
                    diagnostic?.('member.applied');
                    return;
                }
            } catch (error) {
                diagnostic?.('member.failed', { reason: storageError(error).code });
            }
        }
        if (!applied && context.active()) await dispatch(['member-gone', sourceId, id, head], undefined, lifetime);
    }

    return {
        ready,
        get enabled() { return enabled && context.active(); },
        async message(dispatch: OfflineSend, fields: string[], bytes?: ArrayBuffer) {
            const [kind, key, base, head, signature] = fields;
            if (kind === 'member-hello' && fields.length === 1 && !bytes) {
                send = dispatch;
                return ready();
            }
            if (!enabled || !context.active() || !isDigest(key)) return;
            if (kind === 'member-put' && fields.length === 5 && isDigest(head)) {
                return upload(dispatch, key, { base, head, signature }, bytes);
            }
            if (bytes) return;
            if (kind === 'member-tip' && fields.length === 2) return shared(dispatch, key);
            if (kind === 'member-read' && fields.length === 3 && isDigest(base)) return shared(dispatch, key, base);
            if (kind === 'member-poll' && fields.length === 2) return poll(dispatch, key);
            if (!isDigest(base) || !isDigest(head)) return;
            if (kind === 'member-get' && fields.length === 4) return collect(dispatch, key, base, head, false);
            if (kind === 'member-ack' && (fields.length === 4 || (fields.length === 5 && isDigest(fields[4])))) {
                return collect(dispatch, key, base, head, true, fields[4]);
            }
        }
    };
}
