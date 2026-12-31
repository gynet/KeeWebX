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
    return index.resolve(aggregateMatches(copies.map(c => ({ ...c, status: 'ready' }))),
        copies.map(c => c.provider.id), false);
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

test('a missing response leaves the candidate review-only', () => {
    const index = new VersionIndex();
    index.record('a', [a.version], a.matches);
    const groups = aggregateMatches([{ ...a, status: 'ready' }]);
    expect(index.resolve(groups, ['a', 'b'], true)[0].status).toBe('checking');
    expect(index.resolve(groups, ['a', 'b'], false)[0].status).toBe('unknown');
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
