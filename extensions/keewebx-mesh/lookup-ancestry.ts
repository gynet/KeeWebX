import { planRepair } from '@keewebx/sync/revision-history';
import { localVersionGraph } from './revisions/snapshots';
import { cacheDb } from './store';

const maxAncestors = 32;
const unknown = Object.freeze({ ancestors: Object.freeze([]), complete: false });

/** Only the pinned ciphertext can select a revision. Multiple signed versions
 * of the same bytes would make a content-based reference ambiguous. */
export async function lookupAncestry(fileId: string, vaultId: string, head: string, guard: () => void):
    Promise<{ ancestors: readonly string[]; complete: boolean; superseded?: boolean }> {
    guard();
    const graph = await cacheDb().then(db => localVersionGraph(db, fileId, vaultId, guard)).catch(() => undefined);
    guard();
    if (!graph || graph.missing.length || graph.pending.length) return unknown;
    const { revisions } = graph;
    const selected = revisions.find(row => row.contentHash === head);
    if (!selected || new Set(revisions.map(row => row.contentHash)).size !== revisions.length) return unknown;

    // The repair walk visits every parent once before its children. Check
    // that order even beyond the response limit so a cycle invalidates it all.
    const { required, unavailable } = planRepair({
        revisions: [], pending: [], missing: [selected.revisionId]
    }, revisions);
    if (unavailable.length) return unknown;
    const rows = new Map(revisions.map(row => [row.revisionId, row]));
    const ordered = new Map<string, string>();
    for (const id of required) {
        const row = rows.get(id);
        if (!row || row.parents.some(parent => !ordered.has(parent))) return unknown;
        ordered.set(id, row.contentHash);
    }
    ordered.delete(selected.revisionId);
    const ancestors = [...ordered.values()].slice(-maxAncestors).reverse();
    return { ancestors: Object.freeze(ancestors), complete: ordered.size <= maxAncestors,
        superseded: !graph.heads.includes(selected.revisionId) };
}
