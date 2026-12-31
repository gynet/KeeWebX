import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { aggregateMatches } from '../src/mesh/aggregation';
import type { EntryMatch, VaultVersion } from '../src/mesh/query';
import { readQueryMessage, readVersions, queryProtocol } from '../src/mesh/query-contract';
import { VersionIndex } from '../src/mesh/versions';

const vaultRef = nonce(), entryRef = nonce();
const root = nonce(), left = nonce(), right = nonce(), merged = nonce();
function copy(id: string, head: string | null, ancestors: string[] = [], overrides: Partial<VaultVersion> = {}) {
    const version = { vaultRef, head, ancestors, complete: !!head, superseded: false, ...overrides };
    const provider = { id, name: id };
    const row: EntryMatch = { provider, vaultRef: version.vaultRef, entryRef, versionRef: head ?? nonce(),
        title: 'Same', username: 'demo', vaultName: 'Test' };
    return { version, provider, matches: [row] };
}
function resolve(...copies: ReturnType<typeof copy>[]) {
    const index = new VersionIndex();
    for (const c of copies) index.record(c.provider.id, [c.version], c.matches);
    return index.resolve(aggregateMatches(copies.map(c => ({ ...c, status: 'ready' }))), false);
}
const old = copy('old', root);
const a = copy('a', left, [root]), b = copy('b', right, [root]);

test('a verified merge supersedes both branches in any order and preserves both current devices', () => {
    const first = copy('one', merged, [left, right, root]);
    const second = copy('two', merged, [root, left, right]);
    const accounts = resolve(first, b, second, old, a);
    expect(resolve(old, second, a, b, first)).toEqual(accounts);
    expect(accounts.map(choice => choice.status)).toEqual(['current']);
    expect(accounts[0].sources).toEqual([first.matches[0], second.matches[0]]);
});

test('a hidden successor in the local graph invalidates every copy of its predecessor', () => {
    const retired = copy('retired', root, [], { superseded: true });
    expect(resolve(old, retired)).toEqual([]);
});

test('verified concurrent removal never silently resolves an edit', () => {
    const removed = { ...b, matches: [] };
    expect(resolve(old, a, removed).map(choice => choice.status)).toEqual(['conflict']);
    expect(resolve(old, removed)).toEqual([]);
    expect(resolve(removed, old)).toEqual([]);
});

test('partial, independent or unknown histories never infer a winner', () => {
    for (const other of [copy('second', right, [root], { complete: false }), copy('second', right),
        copy('second', null)]) {
        expect(resolve(a, other).map(choice => choice.status)).toEqual(['unknown', 'unknown']);
        expect(resolve(a, { ...other, matches: [] }).map(choice => choice.status)).toEqual(['unknown']);
    }
});

test('one online answer without history is usable after checking, including legacy replies', () => {
    const solo = copy('a', null);
    const groups = aggregateMatches([{ ...solo, status: 'ready' }]);
    for (const versions of [[solo.version], undefined]) {
        const index = new VersionIndex();
        index.record('a', versions, solo.matches);
        expect(index.resolve(groups, true)[0].status).toBe('checking');
        expect(index.resolve(groups, false)[0].status).toBe('current');
    }
});

test('an unversioned online answer requires review only alongside other evidence for the same vault', () => {
    const index = new VersionIndex();
    const legacy = copy('legacy', null);
    const other = copy('legacy', null, [], { vaultRef: nonce() });
    const matches = [...legacy.matches, ...other.matches];
    index.record('a', [a.version], a.matches);
    index.record('legacy', undefined, matches);
    const groups = aggregateMatches([{ ...a, status: 'ready' }, { provider: legacy.provider, matches, status: 'ready' }]);
    const accounts = index.resolve(groups, false);
    expect(accounts.filter(row => row.vaultRef === vaultRef).map(row => row.status)).toEqual(['unknown', 'unknown']);
    expect(accounts.find(row => row.vaultRef === other.version.vaultRef)?.status).toBe('current');
    // A disconnect must not erase previously observed, potentially divergent evidence.
    const remaining = aggregateMatches([{ ...a, status: 'ready' }]);
    expect(index.resolve(remaining, false)[0].status).toBe('unknown');
});

test('two copies without history cannot implicitly agree through identical picker labels', () => {
    const one = copy('one', null), two = copy('two', null);
    expect(resolve(one, two).map(row => row.status)).toEqual(['unknown', 'unknown']);
    expect(resolve(one, { ...two, matches: [] })[0].status).toBe('unknown');
});

test('a single legacy responder cannot nominate two versions of one entry as current', () => {
    const index = new VersionIndex();
    const { provider, matches: [row] } = copy('legacy', null);
    const matches = [row, { ...row, versionRef: nonce() }];
    index.record(provider.id, undefined, matches);
    const groups = aggregateMatches([{ provider, matches, status: 'ready' }]);
    expect(index.resolve(groups, false).map(item => item.status)).toEqual(['unknown', 'unknown']);
});

test('a proven conflict or a deletion takes precedence over partial coverage', () => {
    const index = new VersionIndex();
    const groups = aggregateMatches([{ ...a, status: 'ready' }, { ...old, status: 'ready' }]);
    index.record('a', [a.version], a.matches);
    index.record('old', [old.version], old.matches);
    index.record('b', [b.version], []);
    const accounts = index.resolve(groups, false);
    expect(accounts.map(row => row.status)).toEqual(['conflict']);
    index.record('removed', [copy('removed', merged, [left, right, root]).version], []);
    expect(index.resolve(groups, false)).toEqual([]);
});

test('an unrelated vault cannot suppress a login even with a duplicated ancestor marker', () => {
    const other = copy('other', right, [root], { vaultRef: nonce() });
    expect(resolve(old, { ...other, matches: [] })[0].status).toBe('current');
});

test('a cycle cannot re-enable either obsolete choice', () => {
    expect(resolve(copy('a', left, [right]), copy('b', right, [left]))).toEqual([]);
});

test('contradictory labels on allegedly identical versions require review', () => {
    const peer = copy('peer', left, [root]);
    const changed = { ...peer, matches: [{ ...peer.matches[0], username: 'different' }] };
    expect(resolve(a, changed).map(account => account.status)).toEqual(['unknown', 'unknown']);
});

test('strict version responses reject undeclared vaults, raw metadata, duplicate IDs and unbounded paths', () => {
    const { version } = a;
    const base = { protocol: queryProtocol, origin: 'https://example.test', queryId: nonce() };
    for (const versions of [[version, version], [{ ...version, deleted: ['other-site'] }],
        [{ ...version, head: null }], [{ ...version, head: 'invalid' }], [{ ...version, complete: 1 }],
        [{ ...version, ancestors: [left] }], [{ ...version, ancestors: [root, root] }],
        [{ ...version, ancestors: new Array(3) }], [{ ...version, ancestors: Array.from({ length: 33 }, () => nonce()) }],
        Array.from({ length: 33 }, () => ({ ...version, vaultRef: nonce() }))]) {
        expect(() => readQueryMessage({ ...base, kind: 'matches', matches: [], versions })).toThrow('invalid');
    }
    expect(() => readQueryMessage({ ...base, kind: 'query', versioned: 'true' })).toThrow('invalid');
    expect(() => readVersions([], a.matches)).toThrow('invalid');
    expect(() => readVersions([version], [...a.matches, ...a.matches])).toThrow('invalid');
    const parsed = readVersions([version], a.matches);
    expect([parsed, parsed[0], parsed[0].ancestors].every(Object.isFrozen)).toBe(true);
});
