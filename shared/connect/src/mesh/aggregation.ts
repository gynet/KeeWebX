import type { DiscoverySource } from './discovery';
import type { EntryMatch, MatchMetadata } from './query';

export interface AccountMatch extends MatchMetadata {
    /** Original picker rows. Each is usable only with its own authenticated session. */
    readonly sources: readonly EntryMatch[];
}

function compare(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** Rebuild from the current verified replies so a withdrawn provider cannot survive a refresh. */
export function aggregateMatches(sources: readonly DiscoverySource[]): readonly AccountMatch[] {
    const groups = new Map<string, Map<string, EntryMatch>>();
    for (const source of sources) {
        if (source.status !== 'ready') continue;
        for (const row of source.matches) {
            if (row.provider.id !== source.provider.id) continue;
            // Conflicting labels stay separate even if the provider repeats the same references.
            // A device-local alias for the vault can legitimately differ.
            const key = JSON.stringify([row.vaultRef, row.entryRef, row.versionRef, row.title, row.username]);
            let group = groups.get(key);
            if (!group) groups.set(key, group = new Map());
            if (!group.has(row.provider.id)) group.set(row.provider.id, row);
        }
    }
    // Stable presentation independent of arrival order. No source is selected here.
    return Object.freeze([...groups.keys()].sort().map(key => {
        const rows = [...groups.get(key)!.values()].sort((a, b) => compare(a.provider.id, b.provider.id));
        const { vaultRef, entryRef, versionRef, title, username, vaultName } = rows[0];
        return Object.freeze({ vaultRef, entryRef, versionRef, title, username, vaultName, sources: Object.freeze(rows) });
    }));
}
