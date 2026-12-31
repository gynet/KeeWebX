import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { aggregateMatches } from '../src/mesh/aggregation';
import type { DiscoverySource } from '../src/mesh/discovery';
import type { EntryMatch, MatchMetadata } from '../src/mesh/query';

const login = Object.freeze({ vaultRef: nonce(), entryRef: nonce(), versionRef: nonce(),
    vaultName: 'Family', title: 'Login', username: 'same@example.test' });
function match(id: string, overrides: Partial<MatchMetadata> = {}): EntryMatch {
    return Object.freeze({ ...login, ...overrides, provider: Object.freeze({ id, name: 'Laptop' }) });
}
function ready(first: EntryMatch, ...more: EntryMatch[]): DiscoverySource {
    return { provider: first.provider, status: 'ready', matches: [first, ...more] };
}

test('replicas keep original live choices and local vault names regardless of reply order', () => {
    const a = match('a'), b = match('b', { vaultName: 'My copy' });
    const other = match('a', { entryRef: nonce() });
    const groups = aggregateMatches([ready(b), ready(a, other)]);
    expect(groups).toHaveLength(2);
    expect(aggregateMatches([ready(other, a), ready(b)])).toEqual(groups);
    const account = groups.find(g => g.entryRef === login.entryRef)!;
    expect(account.vaultName).toBe('Family');
    expect(account.sources[0]).toBe(a);
    expect(account.sources[1]).toBe(b);
    expect(account.sources[1].vaultName).toBe('My copy');
    expect([groups, account, account.sources].every(Object.isFrozen)).toBe(true);
    expect(Object.keys(account).sort()).toEqual([...Object.keys(login), 'sources'].sort());
});

test('equal labels do not merge distinct vaults, entries or saved versions', () => {
    const a = match('a'), b = match('b');
    const groups = aggregateMatches([ready(a, match('a', { vaultRef: nonce() }), match('a', { entryRef: nonce() })),
        ready(b, match('b', { versionRef: nonce() }))]);
    expect(groups.map(g => g.sources.length).sort()).toEqual([1, 1, 1, 2]);
    expect(groups.flatMap(g => g.sources)).toHaveLength(5);
});

test('contradictory titles and usernames never silently replace a choice', () => {
    const groups = aggregateMatches([ready(match('a')), ready(match('b', { title: 'Other' })),
        ready(match('c', { username: 'other@example.test' }))]);
    expect(groups).toHaveLength(3);
});

test('duplicate replies never add another choice for the same device', () => {
    const a = match('a'), b = match('b');
    const [account] = aggregateMatches([ready(a, a), ready(b), ready(a)]);
    expect(account.sources).toEqual([a, b]);
    expect(account.sources[0]).toBe(a);
});

test('each update drops retired or mismatched sources and keeps the surviving choice intact', () => {
    const a = match('a'), b = match('b');
    for (const status of ['pending', 'timeout', 'unavailable'] as const) {
        const [account] = aggregateMatches([{ ...ready(a), status }, ready(b)]);
        expect(account.sources).toHaveLength(1);
        expect(account.sources[0]).toBe(b);
    }
    expect(aggregateMatches([{ ...ready(a), matches: [b] }])).toEqual([]);
    expect(aggregateMatches([])).toEqual([]);
});
