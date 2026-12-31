import type { AccountMatch as Group } from './aggregation';
import type { EntryMatch, VaultVersion } from './query';

/** Current only among observed answers in this search. Offline copies are not compared. */
export type VersionStatus = 'checking' | 'current' | 'unknown' | 'conflict';
export interface AccountMatch extends Group {
    readonly status: VersionStatus;
}

interface Observation extends VaultVersion {
    readonly entries: ReadonlyMap<string, string | null>;
}

/** Round-local evidence survives a disconnect, never credentials, labels or choices.
 * Withdrawing a descendant cannot make a superseded password usable again. */
export class VersionIndex {
    private readonly vaults = new Map<string, Map<string, Observation>>();

    record(provider: string, versions: readonly VaultVersion[] | undefined, rows: readonly EntryMatch[]) {
        // Legacy replies prove only the rows returned. Keep their vaults in the
        // comparison without inventing a snapshot, ancestry or an empty search.
        const evidence = versions ?? [...new Set(rows.map(row => row.vaultRef))].map(vaultRef => ({
            vaultRef, head: null, ancestors: [], complete: false, superseded: false
        }));
        for (const version of evidence) {
            let vault = this.vaults.get(version.vaultRef);
            if (!vault) {
                vault = new Map();
                this.vaults.set(version.vaultRef, vault);
            }
            const entries = new Map<string, string | null>();
            for (const row of rows) {
                if (row.vaultRef !== version.vaultRef) continue;
                // Unversioned peers may repeat an entry with contradictory references.
                entries.set(row.entryRef, entries.has(row.entryRef) ? null : row.versionRef);
            }
            vault.set(provider, { ...version, entries });
        }
    }

    resolve(groups: readonly Group[], checking: boolean): readonly AccountMatch[] {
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
            const status = checking ? 'checking' :
                compare(own, heads, group, contradictory.has(identity(group)), observations.length === 1);
            results.push(Object.freeze({ ...group, vaultName: live[0].vaultName, status, sources: Object.freeze(live) }));
        }
        return Object.freeze(results);
    }
}

function compare(own: Observation | undefined, heads: Observation[], group: Group,
    contradictory: boolean, soleWitness: boolean): VersionStatus {
    if (!own) return 'unknown';
    // One signed reply needs no history to choose its source. Multiple observed
    // copies without comparable heads still require a deliberate choice.
    if (!own.head) return soleWitness && !contradictory &&
        own.entries.get(group.entryRef) === group.versionRef ? 'current' : 'unknown';
    const parents = new Set(own.ancestors);
    // Absence of an edge in a partial history cannot prove either a fork or recency.
    if (own.complete && heads.some(v => v.head && v.head !== own.head && v.complete &&
        v.ancestors.some(id => parents.has(id)))) return 'conflict';
    if (contradictory || heads.some(v => v.head !== own.head ||
        v.entries.get(group.entryRef) !== group.versionRef)) return 'unknown';
    return 'current';
}
