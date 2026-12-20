import type { Identity } from '@keewebx/crypto';
import { validateCatalogCopy } from '@keewebx/sync/catalog';
import { verifyMemberEdit, type MemberEdit, type OfflineGrant } from '@keewebx/sync/offline';
import { signRevision } from '@keewebx/sync/revision';
import { catalogHistory, serialCatalogWrite } from './catalog-backup';
import { StorageError } from './errors';
import type { KdbxBackup } from './kdbx-backups';
import { memberVault, type MemberRecord } from './member-index';
import type { HeadlessStore } from './store';

function metadata({ base, head, signature }: MemberEdit) {
    return { base, head, signature };
}

export function memberBackups(store: HeadlessStore, local: Identity, backup?: KdbxBackup) {
    if (!store.memberEdits) return;
    const { lookup, append, tip, read: readStored, ready, acknowledge: markApplied } = store.memberEdits;

    async function read(grant: OfflineGrant, vaultId: string, row: MemberRecord, current: () => void) {
        current();
        if (row.networkId !== grant.networkId || row.node !== local.publicKey || row.node !== grant.node ||
            row.owner !== grant.owner || row.sourceId !== grant.sourceId || row.recipient !== grant.recipient ||
            row.id !== grant.id) throw new StorageError('integrity');
        const stored = await readStored(vaultId, row.revisionId);
        current();
        if (!stored || stored.revision.deviceId !== local.publicKey || stored.revision.contentHash !== row.head) {
            throw new StorageError('integrity');
        }
        try { await verifyMemberEdit(grant, metadata(row), stored.bytes); }
        catch { throw new StorageError('integrity'); }
        current();
        return stored.bytes;
    }

    function save(grant: OfflineGrant, edit: MemberEdit, bytes: ArrayBuffer,
        current: () => void, authors: readonly OfflineGrant[]) {
        current();
        try { validateCatalogCopy(bytes); }
        catch { throw new StorageError('invalid-snapshot'); }
        const input = bytes.slice(0);
        const { networkId, node, owner, sourceId, recipient, id } = grant;
        const source = { networkId, node, owner, sourceId, recipient, id, ...metadata(edit) };
        return serialCatalogWrite(store, 'member/' + [networkId, node, owner, sourceId, recipient, id].join('/'), async () => {
            current();
            try { await verifyMemberEdit(grant, metadata(source), input); }
            catch { throw new StorageError('invalid-snapshot'); }
            const vaultId = await memberVault(grant);
            const graph = await catalogHistory(store, local, vaultId, current);
            current();
            const existing = lookup(vaultId, source.head);
            if (!existing) {
                const revision = await signRevision(local, { vaultId, parents: graph.heads, timestamp: Date.now() }, input);
                current();
                const publication = grant.edits ? { root: grant.head, authors } : undefined;
                await append({ revision, bytes: input }, { source, publication }, current);
            }
            current();
            const row = lookup(vaultId, source.head);
            if (!row) throw new StorageError('integrity');
            const saved = await read(grant, vaultId, row, current);
            if (!Buffer.from(saved).equals(Buffer.from(input))) throw new StorageError('integrity');
            // A replay may repair an interrupted export, but may never roll
            // the latest member file back to a prior accepted snapshot.
            const older = existing && existing.revisionId !== graph.heads[0];
            if (older && row.ready) return 'unchanged';
            let latest = row, payload = saved;
            if (older) {
                const head = graph.revisions.find(r => r.revisionId === graph.heads[0]);
                const newer = head && lookup(vaultId, head.contentHash);
                if (!newer || newer.revisionId !== graph.heads[0]) throw new StorageError('integrity');
                latest = newer;
                payload = await read(grant, vaultId, latest, current);
            }
            if (backup) {
                await backup({ vaultId, name: 'Member ' + vaultId.slice(0, 12) + ' - ' + grant.name, bytes: payload,
                    current, known: digest => graph.revisions.some(revision => revision.contentHash === digest) });
            }
            current();
            if (!latest.ready) ready(vaultId, latest.ordinal, current);
            return existing ? 'unchanged' : 'saved';
        });
    }

    // Acknowledgement retires only the earliest unapplied edit of this
    // author. Dropped replies or duplicate ACKs cannot skip the next edit.
    async function pending(grant: OfflineGrant, current: () => void, head?: string) {
        const vaultId = await memberVault(grant);
        current();
        const row = lookup(vaultId);
        if (!row || (head !== undefined && head !== row.head)) return;
        const bytes = await read(grant, vaultId, row, current);
        if (!row.ready) await save(grant, metadata(row), bytes, current, []);
        if (lookup(vaultId)?.ordinal !== row.ordinal) return;
        return {
            ordinal: row.ordinal, edit: { id: grant.id, ...metadata(row) }, bytes,
            acknowledge(ownerResult?: string) {
                current();
                markApplied(vaultId, row, current, ownerResult ? { ownerAtAck: grant.head, ownerResult } : undefined);
            }
        };
    }
    // The caller has already selected live editing grants for this root.
    // A revoked author makes the pointer invisible, even to other editors.
    function shared(grant: OfflineGrant, authors: readonly OfflineGrant[]) {
        if (!grant.edits) return;
        const row = tip(grant, grant.head);
        if (!row) return;
        const author = authors.find(a => a.id === row.id && a.recipient === row.recipient);
        if (!author) return;
        return {
            author, edit: metadata(row),
            // SQLite and its CAS pointer survive a crash before the KDBX
            // flush. Repair that exact write before advertising it as saved.
            repair: row.ready ? undefined : async (current: () => void) => {
                const bytes = await read(author, await memberVault(author), row, current);
                await save(author, metadata(row), bytes, current, []);
                if (tip(grant, grant.head)?.ordinal !== row.ordinal) throw new StorageError('busy');
            },
            async read(current: () => void) {
                const bytes = await read(author, await memberVault(author), row, current);
                if (tip(grant, grant.head)?.ordinal === row.ordinal) return bytes;
            }
        };
    }
    return { save, pending, shared };
}
