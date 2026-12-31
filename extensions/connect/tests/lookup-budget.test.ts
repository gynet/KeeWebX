import { expect, mock, test } from 'bun:test';
import { withLookupClient } from '@keewebx/connect-sdk/mesh/query';
import { generateIdentity, identity, nonce } from '../../../shared/crypto/src';
import { wire } from '../../../shared/connect/tests/pair-wire';
import { betaOrigin } from '../app/mesh/beta';
import { LookupInactive, serveAppLookup, type LookupHost } from '../app/mesh/lookup';
import { allowVaultSearch, LookupBudget } from '../app/mesh/lookup-budget';

test('each browser gets ten searches in a rolling minute, with no penalty for a refusal', () => {
    let now = 0;
    const budget = new LookupBudget(() => now);
    expect(budget.take('one')).toBe(true);
    now = 1000;
    for (let i = 0; i < 9; i++) expect(budget.take('one')).toBe(true);
    now = 59_999;
    expect(budget.take('one')).toBe(false);
    expect(budget.take('two')).toBe(true);
    now = 60_000;
    expect(budget.take('one')).toBe(true);
    expect(budget.take('one')).toBe(false);
    now = 61_000;
    for (let i = 0; i < 9; i++) expect(budget.take('one')).toBe(true);
    expect(budget.take('one')).toBe(false);
});

test('key churn cannot evict a live limit and expired slots become reusable', () => {
    let now = 0;
    const budget = new LookupBudget(() => now);
    for (let i = 0; i < 10; i++) expect(budget.take('0')).toBe(true);
    for (let i = 1; i < 64; i++) expect(budget.take(String(i))).toBe(true);
    expect(budget.take('64')).toBe(false);
    expect(budget.take('0')).toBe(false);
    expect(budget.take('1')).toBe(true);
    now = 60_000;
    expect(budget.take('64')).toBe(true);
});

// Use a fresh listener, admission and signed session each time. No database or login is needed.
async function fixture() {
    const owner = await identity(await generateIdentity());
    const keys = await generateIdentity();
    const clientKey = (await identity(keys)).publicKey;
    const find = mock(async () => []);
    const version = mock(async () => ({
        vaultRef: nonce(), head: nonce(), ancestors: [], complete: true, superseded: false
    }));
    function open(count: number, versioned: boolean) {
        const { transport, endpoints } = wire();
        const channel = { transport, network: { relays: [], stun: [] } };
        const link = { ownerKey: owner.publicKey, clientKey, origin: betaOrigin,
            admission: nonce(), networkId: nonce(), secret: nonce() };
        const signal = AbortSignal.timeout(2000);
        const host: LookupHost<number> = {
            ...channel,
            async lookup(_admission, active) {
                return {
                    link, identity: owner, signal: active, files: Array.from({ length: count }, (_, i) => i),
                    current: () => !active.aborted, async verify() {}, version: versioned ? version : undefined
                };
            }
        };
        const server = serveAppLookup(host, link.admission, signal, find);
        const query = (dismiss = false) => withLookupClient({
            ...channel, signal, profile: { link, keys }, provider: { id: owner.publicKey, name: 'Lab' },
            origin: betaOrigin, current: () => !signal.aborted, async deliver() { throw Error('Unexpected fill'); }
        }, async client => {
            if (dismiss) return [];
            return versioned ? (await client.queryVersions(betaOrigin, nonce())).matches : client.query(betaOrigin);
        });
        return { server, query, endpoints };
    }
    return { open, find, version, clientKey };
}

test('an authenticated session closed before issuing a query spends no search slot', async () => {
    const { open, find, clientKey } = await fixture();
    const { server, query } = open(1, false);
    const [, client] = await Promise.allSettled([server, query(true)]);
    expect(client.status).toBe('fulfilled');
    expect(find).not.toHaveBeenCalled();
    for (let i = 0; i < 10; i++) expect(allowVaultSearch(clientKey, 1)).toBe(true);
    expect(allowVaultSearch(clientKey, 1)).toBe(false);
});

for (const versioned of [false, true]) {
    test('reject 33 vaults before a search and accept 32 · ' + (versioned ? 'versioned' : 'plain'), async () => {
        const { open, find, version } = await fixture();
        const oversized = open(33, versioned);
        await expect(oversized.server).rejects.toBeInstanceOf(LookupInactive);
        expect(oversized.endpoints).toHaveLength(0);
        expect(find).not.toHaveBeenCalled();
        expect(version).not.toHaveBeenCalled();
        const { server, query } = open(32, versioned);
        expect(await Promise.all([server, query()])).toEqual([undefined, []]);
        expect(find).toHaveBeenCalledTimes(32);
        expect(version).toHaveBeenCalledTimes(versioned ? 32 : 0);
    });
}

test('fresh admissions and alternating query types cannot reset the direct fill budget', async () => {
    const { open, find, version, clientKey } = await fixture();
    // The direct App callback calls this guard after verifying the signed request.
    expect(allowVaultSearch(clientKey, 33)).toBe(false);
    expect(allowVaultSearch(clientKey, 1)).toBe(true);
    for (let i = 0; i < 9; i++) {
        const { server, query } = open(2, i % 2 === 1);
        expect(await Promise.all([server, query()])).toEqual([undefined, []]);
    }
    expect(allowVaultSearch(clientKey, 1)).toBe(false);
    const { server, query } = open(2, true);
    const results = await Promise.allSettled([server, query()]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(find).toHaveBeenCalledTimes(18);
    expect(version).toHaveBeenCalledTimes(8);
});
