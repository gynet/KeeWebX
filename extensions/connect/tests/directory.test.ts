import { expect, mock, test } from 'bun:test';
import { probeDirectProvider, receiveDirectDirectory, requestDirectFill } from '@keewebx/connect-sdk/mesh/client';
import { providerLink, serveDirectFill, type PairTransport } from '@keewebx/connect-sdk/mesh/provider';
import { generateIdentity, identity, nonce } from '../../../shared/crypto/src';
import { wire } from '../../../shared/connect/tests/pair-wire';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { guardedChannel, serveDirectories } from '../app/mesh/directory';
import { betaOrigin } from '../app/mesh/beta';

async function fixture() {
    const bus = wire();
    const keys = await generateIdentity();
    const clientKey = (await identity(keys)).publicKey;
    const owner = await identity(await generateIdentity());
    const ownerKey = owner.publicKey;
    const member = (await identity(await generateIdentity())).publicKey;
    const link = { ownerKey, clientKey, origin: betaOrigin, networkId: nonce(), admission: nonce(), secret: nonce() };
    const stop = new AbortController();
    const channel = { network: { relays: ['wss://test.invalid'], stun: [] }, transport: bus.transport };
    const verify = mock(async () => {});
    const update = mock(async (_id: string, _routes: ReadonlyMap<string, string>) => [ownerKey]);
    const host = {
        ...channel, identity: owner, owner: true, signal: stop.signal, clients: [link],
        providers: [ownerKey, member], verify, updateProviders: update
    };
    const refresh = (pair = keys) => receiveDirectDirectory(channel, { keys: pair, link }, stop.signal);
    return { host, stop, refresh, verify, update, bus, ownerKey, member, link, profile: { keys, link } };
}

async function until(done: () => boolean) {
    for (let i = 0; i < 100 && !done(); ++i) await Bun.sleep(2);
    expect(done()).toBe(true);
}

test('only the owner serves the browser, automatically, with the filtered list and no repeated writes', async () => {
    const { host, stop, refresh, update, bus, ownerKey, member, link } = await fixture();
    using clock = deadlineClock();
    try {
        await serveDirectories({ ...host, owner: false }, stop.signal, () => true);
        await serveDirectories(host, stop.signal, () => false);
        expect(update).not.toHaveBeenCalled();
        expect(bus.endpoints).toHaveLength(0);
        await serveDirectories(host, stop.signal, () => true);
        expect(await refresh()).toEqual([ownerKey]);
        expect(update.mock.calls[0][0]).toBe(link.admission);
        expect(update.mock.calls[0][1].get(member)).toBe((await providerLink(link, member)).secret);
        await until(() => clock.pendingCount === 1);
        clock.advance(1200);
        expect(await refresh()).toEqual([ownerKey]);
        expect(bus.sent.filter(part => part === 'directory')).toHaveLength(2);
        expect(update).toHaveBeenCalledTimes(1);
    } finally { stop.abort(); }
});

test('an unpaired key cannot receive the directory even with the route secret', async () => {
    const { host, stop, refresh, bus } = await fixture();
    try {
        await serveDirectories(host, stop.signal, () => true);
        await expect(refresh(await generateIdentity())).rejects.toThrow();
        expect(bus.sent).not.toContain('directory');
    } finally { stop.abort(); }
});

test.each(['hidden', 'revoked', 'expired'])('directory dispatch fails closed if %s after signing', async reason => {
    const { host, stop, refresh, verify, bus } = await fixture();
    using clock = deadlineClock();
    let visible = true, buffered = false;
    const guarded: PairTransport = {
        open(...args) {
            const actual = bus.transport.open(...args);
            return {
                ...actual,
                async send(frame, bytes, authorize) {
                    if (frame[3] === 'directory') {
                        buffered = true;
                        if (reason === 'hidden') visible = false;
                        if (reason === 'revoked') verify.mockRejectedValue(Error('revoked'));
                        if (reason === 'expired') clock.sleep(60_000);
                    }
                    return actual.send(frame, bytes, authorize);
                }
            };
        }
    };
    try {
        await serveDirectories({ ...host, transport: guarded }, stop.signal, () => visible);
        await expect(refresh()).rejects.toThrow();
        expect(buffered).toBe(true);
        expect(bus.sent).not.toContain('directory');
    } finally { stop.abort(); }
});

test.each(['pong', 'fill', 'done'])('late host revocation suppresses a buffered %s', async operation => {
    const { host, stop, verify, bus, ownerKey, link, profile } = await fixture();
    const transport: PairTransport = {
        open(...args) {
            const actual = bus.transport.open(...args);
            return {
                ...actual,
                async send(frame, bytes, authorize) {
                    if (frame[4] === operation) verify.mockRejectedValue(Error('revoked'));
                    return actual.send(frame, bytes, authorize);
                }
            };
        }
    };
    const current = () => !stop.signal.aborted;
    const approve = mock(async () => ({ current, read: () => ({ username: 'test', password: 'synthetic' }) }));
    try {
        const results = await Promise.allSettled([
            serveDirectFill({
                ...guardedChannel({ ...host, transport }, current),
                identity: host.identity, signal: stop.signal, link, current, allowOrigin: () => true, approve
            }),
            operation === 'pong' ? probeDirectProvider(host, profile, stop.signal, ownerKey) :
                requestDirectFill(host, profile, betaOrigin, stop.signal, ownerKey)
        ]);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(approve).toHaveBeenCalledTimes(operation === 'pong' ? 0 : 1);
        expect(bus.sent).not.toContain(operation);
        expect(verify).toHaveBeenCalled();
    } finally { stop.abort(); }
});

test('a timed out listener cools down before retrying, and closes immediately on abort', async () => {
    const { host, stop, bus, update } = await fixture();
    using clock = deadlineClock();
    try {
        await serveDirectories(host, stop.signal, () => true);
        await until(() => bus.endpoints.length === 1);
        clock.advance(60_000);
        await until(() => bus.endpoints[0].closed && clock.pendingCount === 1);
        clock.advance(1199);
        await Bun.sleep(5);
        expect(bus.endpoints).toHaveLength(1);
        clock.advance(1);
        await until(() => bus.endpoints.length === 2);
        stop.abort();
        expect(bus.endpoints[1].closed).toBe(true);
        clock.advance(120_000);
        expect(bus.endpoints).toHaveLength(2);
        expect(update).toHaveBeenCalledTimes(1);
    } finally { stop.abort(); }
});
