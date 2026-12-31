import type { EntryMatch } from './query';
import type { AccountMatch as VersionedAccount } from './versions';

export type Quality = 'direct' | 'relay' | 'unknown';
export interface AccountMatch extends VersionedAccount {
    readonly recommended?: EntryMatch;
}

const pathScore = { direct: 2, relay: 1, unknown: 0 };
function compare(a: string, b: string) {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** Rank only live, version-filtered rows. A recommendation chooses an approval
 * device among observed replies and says nothing about offline copies. */
export function rankAccounts(accounts: readonly VersionedAccount[], paths: ReadonlyMap<string, Quality>): readonly AccountMatch[] {
    const score = (row: EntryMatch) => pathScore[paths.get(row.provider.id) ?? 'unknown'];
    const ranked = accounts.map(account => {
        const sources = Object.freeze([...account.sources].sort((a, b) =>
            score(b) - score(a) || compare(a.provider.id, b.provider.id)));
        const recommended = account.status === 'current' ? sources[0] : undefined;
        return Object.freeze({ ...account, sources, recommended, vaultName: sources[0].vaultName });
    });
    return Object.freeze(ranked.sort((a, b) =>
        Number(!!b.recommended) - Number(!!a.recommended) ||
        compare(a.username, b.username) || compare(a.title, b.title) || compare(a.vaultName, b.vaultName) ||
        compare(a.sources[0].provider.id, b.sources[0].provider.id) ||
        compare(a.entryRef, b.entryRef) || compare(a.versionRef, b.versionRef)));
}
