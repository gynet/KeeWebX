import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { rankAccounts, type Quality } from '../src/mesh/routing';
import type { AccountMatch } from '../src/mesh/versions';

const metadata = { vaultRef: nonce(), entryRef: nonce(), versionRef: nonce(),
    username: 'demo', title: 'Login', vaultName: 'Shared' };
const rows = ['b', 'a', 'd', 'c'].map(id => ({ ...metadata, provider: { id, name: 'Device' } }));
const account: AccountMatch = { ...metadata, sources: rows, status: 'current' };
const paths = new Map<string, Quality>([['d', 'direct'], ['b', 'relay'], ['c', 'direct']]);

function permutations<T>(items: T[]): T[][] {
    return items.length ? items.flatMap((item, i) =>
        permutations(items.filter((_, j) => i !== j)).map(rest => [item, ...rest])) : [[]];
}

test('all 24 reply orders select the same verified path and keep original handles', () => {
    for (const sources of permutations(rows)) {
        const [choice] = rankAccounts([{ ...account, sources }], paths);
        expect(choice.recommended).toBe(rows[3]);
        expect(choice.sources.map(s => s.provider.id)).toEqual(['c', 'd', 'b', 'a']);
        expect(choice.sources[2]).toBe(rows[0]);
        expect(Object.isFrozen(choice.sources)).toBe(true);
    }
});

test('missing metrics break ties by provider identity, never response order', () => {
    expect(rankAccounts([account], new Map())[0].recommended).toBe(rows[1]);
});

test('an unavailable preferred source cannot return through path hints', () => {
    const [choice] = rankAccounts([{ ...account, sources: rows.slice(0, 2) }], paths);
    expect(choice.recommended).toBe(rows[0]);
});

test('pending, unknown and conflicting versions have no default', () => {
    for (const status of ['checking', 'unknown', 'conflict'] as const) {
        expect(rankAccounts([{ ...account, status }], paths)[0].recommended).toBeUndefined();
    }
});

test('account ordering is stable across replies with reviewed versions following current ones', () => {
    const all = [account, { ...account, username: 'alice' }, { ...account, status: 'conflict' as const, username: 'a' }];
    for (const items of permutations(all)) {
        expect(rankAccounts(items, paths).map(a => a.username)).toEqual(['alice', 'demo', 'a']);
    }
});
