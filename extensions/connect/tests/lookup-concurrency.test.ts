import { expect, mock, test } from 'bun:test';
import { withLookupClient } from '@keewebx/connect-sdk/mesh/query';
import { maxMatches } from '@keewebx/connect-sdk/mesh/query-provider';
import { generateIdentity, identity, nonce } from '../../../shared/crypto/src';
import { wire } from '../../../shared/connect/tests/pair-wire';
import { betaOrigin } from '../app/mesh/beta';
import { serveAppLookup, type LookupHost } from '../app/mesh/lookup';
import { allowVaultSearch } from '../app/mesh/lookup-budget';

const files = [0, 1, 2, 3, 4, 5];

// Hold individual vaults without relying on a particular machine's timing.
class Reads {
    readonly started: number[] = [];
    readonly entered = files.map(() => Promise.withResolvers<void>());
    readonly gates = files.map(() => Promise.withResolvers<void>());

    async read(file: number) {
        this.started.push(file);
        this.entered[file].resolve();
        await this.gates[file].promise;
    }
    release() { for (const gate of this.gates) gate.resolve(); }
}

async function fixture(counts = files.map(() => 1)) {
    const owner = await identity(await generateIdentity());
    const keys = await generateIdentity();
    const clientKey = (await identity(keys)).publicKey;
    const link = { ownerKey: owner.publicKey, clientKey, origin: betaOrigin,
        admission: nonce(), networkId: nonce(), secret: nonce() };
    const { transport, endpoints } = wire();
    const channel = { transport, network: { relays: [], stun: [] } };
    const find = new Reads(), versions = new Reads();
    const state = { current: true, durable: true };
    const grant = new AbortController(), page = new AbortController();
    const refs = files.map(() => nonce());
    const approve = mock(async () => null);
    const active: AbortSignal[] = [];
    const host: LookupHost<number> = {
        ...channel,
        async lookup(_, signal) {
            active.push(signal);
            return {
                link, identity: owner, signal: grant.signal, files,
                current: () => state.current,
                async verify() { if (!state.durable) throw Error('Changed grant'); },
                async version(file) {
                    await versions.read(file);
                    return { vaultRef: refs[file], head: nonce(), ancestors: [], complete: true, superseded: false };
                }
            };
        }
    };
    const server = serveAppLookup(host, link.admission, AbortSignal.timeout(2500), async (file, _, signal) => {
        active.push(signal);
        await find.read(file);
        return Array.from({ length: counts[file] }, () => ({
            metadata: { vaultRef: refs[file], entryRef: nonce(), versionRef: nonce(),
                username: 'synthetic', title: 'Login', vaultName: String(file) }, approve
        }));
    });
    const client = withLookupClient({
        ...channel, signal: page.signal, profile: { link, keys }, provider: { id: owner.publicKey, name: 'Lab' },
        origin: betaOrigin, current: () => !page.signal.aborted, async deliver() { throw Error('Unexpected fill'); }
    }, session => session.queryVersions(betaOrigin, nonce()));
    const result = Promise.allSettled([server, client]);
    return { find, versions, state, grant, page, refs, clientKey, result, active, approve, endpoints };
}

test('four concurrent vaults per stage, with ordered results and one shared search slot', async () => {
    const f = await fixture();
    for (const stage of [f.find, f.versions]) {
        await stage.entered[3].promise;
        expect(stage.started).toEqual([0, 1, 2, 3]);
        if (stage === f.find) expect(f.versions.started).toEqual([]);
        stage.gates[2].resolve();
        await stage.entered[4].promise;
        expect(stage.started).toEqual([0, 1, 2, 3, 4]);
        stage.gates[4].resolve();
        await stage.entered[5].promise;
        stage.release();
    }
    const [server, client] = await f.result;
    expect(server.status).toBe('fulfilled');
    if (client.status === 'rejected') throw client.reason;
    expect(client.value.matches.map(row => row.vaultRef)).toEqual(f.refs);
    expect(client.value.versions?.map(row => row.vaultRef)).toEqual(f.refs);
    expect(f.approve).not.toHaveBeenCalled();
    for (let i = 0; i < 9; i++) expect(allowVaultSearch(f.clientKey, files.length)).toBe(true);
    expect(allowVaultSearch(f.clientKey, 1)).toBe(false);
});

for (const step of ['find', 'versions'] as const) {
    for (const reason of ['disconnect', 'revoke', 'stale', 'error']) {
        test(step + ' stops the whole batch on ' + reason, async () => {
            const f = await fixture();
            if (step === 'versions') f.find.release();
            const stage = f[step];
            await stage.entered[3].promise;
            if (reason === 'disconnect') f.page.abort();
            if (reason === 'revoke') f.grant.abort();
            if (reason === 'stale') {
                f.state.current = false;
                stage.gates[2].resolve();
            }
            if (reason === 'error') stage.gates[2].reject(Error('Private vault error'));
            const result = await f.result;
            expect(result.map(r => r.status)).toEqual(['rejected', 'rejected']);
            expect(f.active.every(signal => signal.aborted)).toBe(true);
            stage.release();
            await Bun.sleep(0); // Let late reads drain before checking the queue.
            expect(stage.started).toEqual([0, 1, 2, 3]);
            if (step === 'find') expect(f.versions.started).toEqual([]);
            expect(f.approve).not.toHaveBeenCalled();
            expect(f.endpoints.every(endpoint => endpoint.closed)).toBe(true);
        });
    }
}

test('a durable revoke during the final version read blocks all metadata', async () => {
    const f = await fixture();
    f.find.release();
    await f.versions.entered[3].promise;
    f.state.durable = false;
    f.versions.release();
    expect((await f.result).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(f.approve).not.toHaveBeenCalled();
});

for (const extra of [0, 1]) {
    test('non-reserving adapters share the same cap across vaults · ' + (maxMatches + extra), async () => {
        const f = await fixture([maxMatches / 2, maxMatches / 2, extra, 0, 0, 0]);
        f.find.release();
        f.versions.release();
        const [server, client] = await f.result;
        expect(server.status).toBe(extra ? 'rejected' : 'fulfilled');
        expect(client.status).toBe(server.status);
        if (client.status === 'fulfilled') expect(client.value.matches).toHaveLength(maxMatches);
        if (extra) expect(f.versions.started).toEqual([]);
    });
}
