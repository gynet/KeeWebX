import type { AccountMatch as Group } from './aggregation';
import type { EntryMatch, VaultVersion } from './query';

export type VersionStatus = 'checking' | 'current' | 'unknown' | 'conflict';
export interface AccountMatch extends Group {
    readonly status: VersionStatus;
}

interface Observation extends VaultVersion {
    readonly entries: ReadonlyMap<string, string>;
}

/** Round-local evidence survives a disconnect, never credentials, labels or choices.
 * Withdrawing a descendant cannot make a superseded password usable again. */
export class VersionIndex {
    private readonly vaults = new Map<string, Map<string, Observation>>();
    private readonly answered = new Set<string>();

    record(provider: string, versions: readonly VaultVersion[] | undefined, rows: readonly EntryMatch[]) {
        if (!versions) return;
        this.answered.add(provider);
        for (const version of versions) {
            let vault = this.vaults.get(version.vaultRef);
            if (!vault) {
                vault = new Map();
                this.vaults.set(version.vaultRef, vault);
            }
            const entries = new Map(rows.filter(row => row.vaultRef === version.vaultRef)
                .map(row => [row.entryRef, row.versionRef]));
            vault.set(provider, { ...version, entries });
        }
    }

    resolve(groups: readonly Group[], providers: readonly string[], checking: boolean, partial = false): readonly AccountMatch[] {
        const incomplete = partial || providers.some(id => !this.answered.has(id));
        // Aggregation splits groups with contradictory labels, even for identical references.
        const seen = new Set<string>(), contradictory = new Set<string>();
        const identity = (g: Group) => g.vaultRef + g.entryRef + g.versionRef;
        for (const group of groups) {
            const key = identity(group);
            if (seen.has(key)) contradictory.add(key);
            seen.add(key);
        }
        const results: AccountMatch[] = [];
        for (const group of groups) {
            const vault = this.vaults.get(group.vaultRef);
            const observations = vault ? [...vault.values()] : [];
            // A scoped descendant search supersedes the entire older result, including
            // rows absent after permanent deletion, recycling, expiry or a site change.
            const superseded = new Set(observations.flatMap(v => v.ancestors));
            for (const v of observations) if (v.superseded && v.head) superseded.add(v.head);
            const live = group.sources.filter(row => {
                const head = vault?.get(row.provider.id)?.head;
                return !head || !superseded.has(head);
            });
            if (!live.length) continue;
            const heads = observations.filter(v => !v.head || !superseded.has(v.head));
            const own = vault?.get(live[0].provider.id);
            const uncertain = incomplete || contradictory.has(identity(group));
            const status = checking ? 'checking' : compare(own, heads, group, uncertain);
            results.push(Object.freeze({ ...group, vaultName: live[0].vaultName, status, sources: Object.freeze(live) }));
        }
        return Object.freeze(results);
    }
}

function compare(own: Observation | undefined, heads: Observation[], group: Group, incomplete: boolean): VersionStatus {
    if (!own?.head) return 'unknown';
    const parents = new Set(own.ancestors);
    // Absence of an edge in a partial history cannot prove either a fork or recency.
    if (own.complete && heads.some(v => v.head && v.head !== own.head && v.complete &&
        v.ancestors.some(id => parents.has(id)))) return 'conflict';
    if (incomplete || heads.some(v => v.head !== own.head ||
        v.entries.get(group.entryRef) !== group.versionRef)) return 'unknown';
    return 'current';
}
