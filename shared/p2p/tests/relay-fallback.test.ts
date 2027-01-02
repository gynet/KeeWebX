import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { pair, pairingDirectMs, route, type Pair } from '../src/pairing';
import { UnansweredRelay } from '../src/relay-fallback';
import { connect } from '../src/session';
import { ChannelInterrupted, createTurnGrant, type Network, type PairTransport, type TurnGrant } from '../src/transport';
import { link, me, network } from './link';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function temporaryRelay() {
    return createTurnGrant({
        kind: 'keewebx', url: 'turns:turn.example.org:443?transport=tcp',
        username: 'synthetic-username', credential: 'synthetic-credential', expiresAt: Date.now() + 120_000
    });
}

function observedLink(pendingLocalOffer = false) {
    const wire = link();
    const retireDirectOffers = mock(() => {});
    const firstRelay = Promise.withResolvers<void>();
    const reopened = Promise.withResolvers<void>();
    let notify!: () => void;
    const bothRelayed = new Promise<void>(resolve => { notify = resolve; });
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            if (address.turn) firstRelay.resolve();
            else if (wire.endpoints.length > 2) reopened.resolve();
            if (wire.endpoints.filter(entry => entry.address.turn).length === 2) notify();
            if (address.turn && pendingLocalOffer) return { ...channel, pendingLocalOffer };
            return address.turn ? channel : { ...channel, retireOffers: retireDirectOffers };
        }
    };
    return { ...wire, firstRelayed: firstRelay.promise, reopened: reopened.promise, bothRelayed, transport, retireDirectOffers };
}

async function editors(requestRelay: Network['requestRelay'], purpose: 'sync' | 'catalog' = 'sync',
    options?: { backup?: 'first' | 'both'; pendingLocalOffer?: boolean; recover?: boolean }) {
    const wire = observedLink(options?.pendingLocalOffer);
    const room = await route(nonce(), { ...network, requestRelay }, purpose);
    const keys = await Promise.all([me(), me()]);
    const messages: string[][] = [], failures: unknown[] = [];
    let failed!: () => void;
    const closed = new Promise<void>(resolve => { failed = resolve; });
    const sessions = keys.map((key, i) =>
        connect(wire.transport, room, key, purpose, keys[1 - i].publicKey, {
            liveCatalog: !!options?.backup && (i === 0 || options.backup === 'both'),
            fastFallback: options?.recover, recoverUnansweredRelay: options?.recover,
            check() {}, async ready() {}, async message(fields) { messages.push(fields); },
            closed(error) { failures.push(error); failed(); }
        }));
    return { wire, sessions, messages, failures, closed };
}

test('relay-only waits for a peer, skips the direct timer on both sides and binds to the hosted room', async () => {
    const grant = temporaryRelay();
    const requestRelay = mock(async () => grant);
    const secret = nonce();
    const wire = observedLink();
    const keys = await Promise.all([me(), me()]);
    const rooms = await Promise.all([true, false].map(relayOnly => route(secret, { ...network, requestRelay, relayOnly }, 'sync')));
    const sessions = keys.map((key, i) => connect(wire.transport, rooms[i], key, 'sync', keys[1 - i].publicKey, {
        check() {}, async ready() {}, async message() {}, closed() {}
    }));
    try {
        const [client, app] = wire.endpoints;
        jest.advanceTimersByTime(10_000);
        expect(requestRelay).not.toHaveBeenCalled();
        expect(client.address.relayOnly).toBe(true);
        expect(app.address.relayOnly).toBeUndefined();
        client.events.negotiating!();
        app.events.negotiating!(Promise.resolve(), true);
        await Promise.resolve();
        jest.advanceTimersByTime(500);
        expect(requestRelay).toHaveBeenCalledTimes(2);
        await wire.bothRelayed;
        expect(wire.endpoints[2].address.room).not.toBe(client.address.room);
        expect(wire.endpoints[2].address.relayOnly).toBeUndefined();
        expect(wire.endpoints[3].address.room).toBe(wire.endpoints[2].address.room);
        await wire.handshake();
    } finally { await Promise.all(sessions.map(s => s.close())); }
});

test('relay-only fails closed without permission or on an unexpected direct binding', async () => {
    await expect(route(nonce(), { ...network, relayOnly: true }, 'sync')).rejects.toThrow();
    const wire = link();
    const requestRelay = mock(async () => temporaryRelay());
    const room = await route(nonce(), { ...network, requestRelay, relayOnly: true }, 'sync');
    const failed = mock(() => {});
    const session = connect(wire.transport, room, await me(), 'sync', (await me()).publicKey, {
        check() {}, async ready() {}, async message() {}, closed: failed
    });
    try {
        await wire.endpoints[0].events.connected(nonce(), nonce());
        expect(failed).toHaveBeenCalledTimes(1);
        expect(wire.endpoints[0].closed).toBe(true);
        expect(wire.queue).toHaveLength(0);
        expect(requestRelay).not.toHaveBeenCalled();
    } finally { await session.close(); }
});

test('absent peers, discovery failures and successful direct sessions never request a relay', async () => {
    // Only discovery and ICE use a simulated clock. Generate and verify the
    // signed session on the normal event loop, outside the fallback window.
    jest.useRealTimers();
    const request = mock(async () => temporaryRelay());
    const { wire, sessions, messages } = await editors(request);
    try {
        jest.useFakeTimers();
        const [left, right] = wire.endpoints;
        left.events.unreachable!('relay');
        jest.advanceTimersByTime(90_000);
        expect(request).not.toHaveBeenCalled();
        for (const side of [left, right]) {
            expect(side.address.turn).toBeUndefined();
            side.events.negotiating!();
        }
        jest.advanceTimersByTime(9_999);
        await wire.bind();
        // A binding must cancel both deadlines even before proofs arrive.
        left.events.unreachable!('peer');
        jest.advanceTimersByTime(60_000);
        expect(request).not.toHaveBeenCalled();
        jest.useRealTimers();
        await wire.drain();
        expect(sessions[0].ping).toBeUndefined();
        expect(sessions[0].liveCatalog).toBe(false);
        left.events.unreachable!('peer');
        await sessions[0].send(['direct']);
        await wire.drain();
        expect(messages).toEqual([['direct']]);
        expect(request).not.toHaveBeenCalled();
    } finally { await Promise.all(sessions.map(session => session.close())); }
});

test('only the authenticated winning channel supplies a live connection path', async () => {
    const grant = temporaryRelay();
    const wire = observedLink();
    const room = await route(nonce(), { ...network, requestRelay: async () => grant }, 'catalog');
    let path: 'relay' | undefined = 'relay';
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            return { ...channel, get connectionPath() { return address.turn ? path : 'direct' as const; } };
        }
    };
    const keys = await Promise.all([me(), me()]);
    const sessions = keys.map((key, i) => connect(transport, room, key, 'catalog', keys[1 - i].publicKey, {
        check() {}, async ready() {}, async message() {}, closed() {}
    }));
    try {
        const [session] = sessions;
        expect(session.connectionPath).toBeUndefined();
        for (const side of wire.endpoints) side.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        expect(session.connectionPath).toBeUndefined();
        await wire.handshake();
        expect(session.connectionPath).toBe('relay');
        path = undefined;
        expect(session.connectionPath).toBeUndefined();
        path = 'relay';
        await session.close();
        expect(session.connectionPath).toBeUndefined();
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

const features = [
    'liveCatalog', 'interactiveCatalog', 'vaultReports', 'editorPolicies', 'revisionOrigin', 'deviceVersions', 'componentVersions', 'ownerTransfer', 'offlineVaults'
] as const;
test.each(features)('relay fallback negotiates %s and keeps pings out of band', async feature => {
    const grant = temporaryRelay();
    const wire = observedLink();
    const room = await route(nonce(), { ...network, requestRelay: async () => grant }, 'catalog');
    const reply = Promise.withResolvers<number>();
    const ping = mock(() => reply.promise);
    const reportsVersion = feature === 'deviceVersions' || feature === 'componentVersions';
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            return address.turn ? {
                ...channel, deviceVersions: reportsVersion, componentVersions: feature === 'componentVersions',
                [feature]: true, ping
            } : channel;
        }
    };
    const keys = await Promise.all([me(), me()]);
    const received: string[][] = [];
    const versions: string[] = [];
    const components: (string | undefined)[] = [];
    const ready: boolean[] = [];
    const sessions = keys.map((key, i) =>
        connect(transport, room, key, 'catalog', keys[1 - i].publicKey, {
            [feature]: true, check() {}, closed() {},
            ...(reportsVersion && {
                deviceVersion: '0.5.0-beta.' + (i + 1),
                componentVersion: '0.1.' + i,
                versioned(version: string, component?: string) { versions[i] = version; components[i] = component; }
            }),
            async ready() { ready.push(sessions[i][feature] === true); },
            async message(fields) { received.push(fields); }
        }));
    try {
        const [session] = sessions;
        expect(session.ping).toBeUndefined();
        for (const side of wire.endpoints) side.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        expect(wire.endpoints.every(side => side.events[feature])).toBe(true);
        expect(session[feature]).toBe(false);
        await expect(session.ping!()).rejects.toThrow('not ready');
        expect(ping).not.toHaveBeenCalled();
        await wire.handshake();
        expect(ready).toEqual([true, true]);
        expect(versions).toEqual(reportsVersion ? ['0.5.0-beta.2', '0.5.0-beta.1'] : []);
        expect(components).toEqual(feature === 'componentVersions' ? ['0.1.1', '0.1.0'] : reportsVersion ? [undefined, undefined] : []);
        const pending = session.ping!();
        await session.send(['listing']);
        await wire.drain();
        reply.resolve(42);
        expect(await pending).toBe(42);
        expect(received).toEqual([['listing']]);
        expect(wire.queue).toHaveLength(0);
        await session.close();
        expect(session[feature]).toBe(false);
    } finally {
        reply.resolve(42);
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test.each(['peer failure', 'ICE interruption'])('%s and a slower remote timeout converge once without disturbing other sessions', async reason => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const direct = await editors(request);
    const catalog = await editors(request, 'catalog');
    try {
        await direct.wire.handshake();
        const { wire } = catalog;
        const [first, second] = wire.endpoints;
        first.events.negotiating!();
        second.events.negotiating!();
        if (reason === 'ICE interruption') first.events.closed(new ChannelInterrupted('ICE interrupted'));
        else first.events.unreachable!('peer');
        // A second notification from the old channel must not start another fallback.
        first.events.unreachable!('peer');
        first.events.closed(new ChannelInterrupted('ICE interrupted'));
        expect(request).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        expect(request).toHaveBeenCalledTimes(2);
        expect(wire.endpoints).toHaveLength(4);
        expect(wire.endpoints.slice(0, 2).every(entry => entry.closed)).toBe(true);
        expect(wire.endpoints[2].address.room).not.toBe(first.address.room);
        expect(wire.endpoints[2].address.turn).toBe(grant);
        await first.events.connected(nonce(), nonce());
        first.events.closed();
        expect(wire.queue).toHaveLength(0);
        expect(wire.retireDirectOffers).not.toHaveBeenCalled();
        await wire.handshake();
        expect(wire.retireDirectOffers).toHaveBeenCalledTimes(2);
        for (const side of [direct, catalog]) {
            await side.sessions[1].send(['updated']);
            await side.wire.drain();
            expect(side.messages).toEqual([['updated']]);
            expect(side.failures).toEqual([]);
        }
        expect(direct.wire.endpoints).toHaveLength(2);
    } finally {
        await Promise.all([...direct.sessions, ...catalog.sessions].map(session => session.close()));
        grant.revoke();
    }
});

test.each(['waiting', 'connected', 'canceled', 'unverified', 'closed'])('no relay request when direct channel is %s', async state => {
    const request = mock(async () => { throw Error('unexpected relay request'); });
    const { sessions, wire, failures } = await editors(request, 'catalog');
    try {
        const [first] = wire.endpoints;
        if (state !== 'waiting') first.events.negotiating!();
        if (state === 'connected') await wire.handshake();
        if (state === 'canceled') await sessions[0].close();
        const error = state === 'unverified' ? Error('direct route required') :
            state === 'closed' ? undefined : new ChannelInterrupted('ICE interrupted');
        first.events.closed(error);
        jest.advanceTimersByTime(60_000);
        expect(request).not.toHaveBeenCalled();
        expect(failures).toEqual(state === 'canceled' ? [] : [error]);
    } finally { await Promise.all(sessions.map(session => session.close())); }
});

test('a relay interruption before the handshake ends the attempt without requesting a second relay', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request, 'catalog');
    try {
        for (const side of wire.endpoints) side.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await wire.bothRelayed;
        const error = new ChannelInterrupted('ICE interrupted');
        for (const side of wire.endpoints.slice(2)) side.events.closed(error);
        jest.advanceTimersByTime(60_000);
        expect(request).toHaveBeenCalledTimes(2);
        expect(failures).toEqual([error, error]);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test.each(['sync', 'catalog'] as const)('%s keeps its ten-second direct window after pairing', async purpose => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { sessions, wire } = await editors(request, purpose);
    try {
        for (const side of wire.endpoints) side.events.negotiating!(new Promise<void>(() => {}));
        jest.advanceTimersByTime(9_999);
        expect(request).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(request).toHaveBeenCalledTimes(2);
        await wire.bothRelayed;
        await wire.handshake();
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('an unanswered interactive relay rejoins direct discovery without replaying a session', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { wire, sessions, messages, failures } = await editors(request, 'sync', { recover: true });
    try {
        // A restarted peer is back in direct discovery before seeing our relay.
        wire.endpoints[0].events.negotiating!();
        jest.advanceTimersByTime(4_000);
        await wire.firstRelayed;
        const abandoned = wire.endpoints[2];
        jest.advanceTimersByTime(7_999);
        expect(abandoned.closed).toBe(false);
        jest.advanceTimersByTime(1);
        await wire.reopened;
        expect(abandoned.closed).toBe(true);
        expect(wire.queue).toHaveLength(0);
        await abandoned.events.connected(nonce(), nonce());
        abandoned.events.closed(new ChannelInterrupted('late'));
        // Both endpoints must authenticate the direct room, not the retired relay.
        await wire.handshake();
        await sessions[0].send(['directory']);
        await wire.drain();
        jest.advanceTimersByTime(60_000);
        expect(messages).toEqual([['directory']]);
        expect(failures).toEqual([]);
        expect(request).toHaveBeenCalledTimes(1);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('interactive rediscovery needs fresh peer evidence and keeps the original relay deadline', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request, 'sync', { recover: true });
    try {
        wire.endpoints[0].events.negotiating!();
        jest.advanceTimersByTime(4_000);
        await wire.firstRelayed;
        jest.advanceTimersByTime(8_000);
        await wire.reopened;
        jest.advanceTimersByTime(2_000);
        expect(request).toHaveBeenCalledTimes(1);
        const fresh = wire.endpoints[3];
        fresh.events.negotiating!();
        jest.advanceTimersByTime(4_000);
        await wire.bothRelayed;
        expect(request).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(30_999);
        expect(failures).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(failures[0]).toBeInstanceOf(UnansweredRelay);
        expect(wire.endpoints).toHaveLength(5);
        expect(wire.endpoints[4].closed).toBe(true);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('a pending interactive offer gets answer grace and a matched relay cannot restart', async () => {
    const grant = temporaryRelay();
    const { sessions, wire, failures } = await editors(async () => grant, 'sync', { recover: true, pendingLocalOffer: true });
    try {
        for (const side of wire.endpoints) side.events.negotiating!();
        jest.advanceTimersByTime(4_000);
        await wire.bothRelayed;
        jest.advanceTimersByTime(22_999);
        for (const side of wire.endpoints.slice(2)) {
            expect(side.closed).toBe(false);
            side.events.negotiating!();
        }
        jest.advanceTimersByTime(10_000);
        await wire.handshake();
        jest.advanceTimersByTime(60_000);
        expect(wire.endpoints).toHaveLength(4);
        expect(failures).toEqual([]);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('closing during relay teardown cancels interactive rediscovery', async () => {
    const grant = temporaryRelay();
    const { sessions, wire } = await editors(async () => grant, 'sync', { recover: true });
    const gate = Promise.withResolvers<void>();
    try {
        wire.endpoints[0].events.negotiating!();
        jest.advanceTimersByTime(4_000);
        await wire.firstRelayed;
        wire.endpoints[2].leaving = gate.promise;
        jest.advanceTimersByTime(8_000);
        expect(wire.endpoints[2].closed).toBe(true);
        const closing = sessions[0].close();
        gate.resolve();
        await closing;
        jest.advanceTimersByTime(60_000);
        expect(wire.endpoints).toHaveLength(3);
    } finally {
        gate.resolve();
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('a paired backup waits for its local answer, then allows four seconds for a direct connection', async () => {
    const grant = temporaryRelay(), answer = Promise.withResolvers<void>();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request, 'catalog', { backup: 'both' });
    try {
        const [web, node] = wire.endpoints;
        node.events.negotiating!(answer.promise);
        jest.advanceTimersByTime(5_000);
        expect(request).not.toHaveBeenCalled();
        answer.resolve();
        await answer.promise;
        web.events.negotiating!();
        jest.advanceTimersByTime(3_999);
        expect(request).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(request).toHaveBeenCalledTimes(2);
        await wire.bothRelayed;
        await wire.handshake();
        jest.advanceTimersByTime(60_000);
        expect(failures).toEqual([]);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('a paired backup meets an older ten-second peer and keeps the matched TURN deadline', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request, 'catalog', { backup: 'first' });
    try {
        for (const side of wire.endpoints) side.events.negotiating!();
        jest.advanceTimersByTime(4_000);
        expect(request).toHaveBeenCalledTimes(1);
        await wire.firstRelayed;
        jest.advanceTimersByTime(6_000);
        await wire.bothRelayed;
        jest.advanceTimersByTime(13_999);
        for (const relay of wire.endpoints.slice(2)) relay.events.negotiating!();
        jest.advanceTimersByTime(25_000);
        expect(failures).toEqual([]);
        await wire.handshake();
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test.each(['idle', 'pending'])('a lone backup TURN room expires from open with %s ICE', async state => {
    const grant = temporaryRelay(), delayed = Promise.withResolvers<TurnGrant>();
    const request = mock(() => delayed.promise);
    const pendingLocalOffer = state === 'pending';
    const { sessions, wire, failures } = await editors(request, 'catalog', { backup: 'both', pendingLocalOffer });
    try {
        // A silent device in discovery never requests TURN. Its peer only
        // saw an offer just before that device suspended.
        wire.endpoints[0].events.negotiating!();
        jest.advanceTimersByTime(4_000);
        expect(request).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(7_000);
        delayed.resolve(grant);
        await wire.firstRelayed;
        jest.advanceTimersByTime((pendingLocalOffer ? 35_000 : 20_000) - 1);
        expect(failures).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(failures[0]).toBeInstanceOf(UnansweredRelay);
        expect(wire.endpoints[2].closed).toBe(true);
        expect(wire.endpoints[1].closed).toBe(false);
        jest.advanceTimersByTime(90_000);
        expect(failures).toHaveLength(1);
        expect(request).toHaveBeenCalledTimes(1);
        expect(wire.endpoints).toHaveLength(3);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('suspending both sides cancels a late backup answer and the pending TURN room deadlines', async () => {
    const grant = temporaryRelay(), answer = Promise.withResolvers<void>();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request, 'catalog', { backup: 'both' });
    try {
        wire.endpoints[0].events.negotiating!(answer.promise);
        wire.endpoints[1].events.negotiating!();
        jest.advanceTimersByTime(4_000);
        await wire.firstRelayed;
        await Promise.all(sessions.map(session => session.close()));
        answer.resolve();
        await answer.promise;
        grant.revoke();
        expect(jest.getTimerCount()).toBe(0);
        jest.advanceTimersByTime(90_000);
        expect(failures).toEqual([]);
        expect(request).toHaveBeenCalledTimes(1);
        expect(wire.endpoints.every(side => side.closed)).toBe(true);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('pairing retains the invitation and requires the normal approval on the replacement channel', async () => {
    const grant = temporaryRelay();
    const requestRelay = mock(async () => grant);
    const wire = observedLink(), codes: string[] = [], peers: Pair[] = [];
    const failures: unknown[] = [], invitations: string[] = [], complete: number[] = [];
    const jobs = [];
    try {
        for (const i of [0, 1]) {
            jobs.push(await pair(wire.transport, await me(), 'device', { ...network, requestRelay }, invitations[0], {
                current: () => true, invite(text) { invitations.push(text); }, compare(code) { codes[i] = code; },
                async paired(peer) { peers[i] = peer; }, failed(reason) { failures.push(reason); },
                complete() { complete.push(i); }
            }));
        }
        const [issuer, standby, scanner] = wire.endpoints;
        jest.advanceTimersByTime(11_000);
        issuer.events.negotiating!();
        scanner.events.negotiating!();
        jest.advanceTimersByTime(3_999);
        expect(requestRelay).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(requestRelay).toHaveBeenCalledTimes(2);
        await wire.bothRelayed;
        expect(standby.closed).toBe(false);
        jest.advanceTimersByTime(35_000);
        await wire.handshake();
        expect(standby.closed).toBe(true);
        expect(invitations).toHaveLength(1);
        expect(codes).toHaveLength(2);
        expect(codes[0]).toBe(codes[1]);
        expect(peers).toHaveLength(0);
        await jobs[0].accept!();
        await wire.drain();
        jest.advanceTimersByTime(2_000);
        expect(peers[0].secret).toBe(peers[1].secret);
        expect(complete.sort()).toEqual([0, 1]);
        expect(failures).toEqual([]);
    } finally {
        jobs.forEach(job => job.stop());
        grant.revoke();
    }
});

// Observe room creation under the fake clock while the new routes resolve.
async function pairingTrial(directOnly?: 'issuer' | 'scanner') {
    const wire = link(), grant = temporaryRelay();
    const invitations: string[] = [], codes: string[] = [], saved: Pair[] = [], failures: unknown[] = [];
    const jobs: Awaited<ReturnType<typeof pair>>[] = [];
    const requestRelay = mock(async () => grant);
    const retrying = mock((_side: number, _reason?: string) => {});
    const bothFailed = Promise.withResolvers<void>();
    let changed = () => {};
    const transport: PairTransport = {
        open(address, events, mode) {
            const channel = wire.transport.open(address, events, mode);
            changed();
            return channel;
        }
    };
    for (const side of [0, 1]) {
        const local = directOnly === (side === 0 ? 'issuer' : 'scanner') ? network : { ...network, requestRelay };
        jobs.push(await pair(transport, await me(), 'device', local, invitations[0], {
            current: () => true, invite(text) { invitations.push(text); }, compare(code) { codes[side] = code; },
            retrying(reason) { retrying(side, reason); },
            async paired(peer) { saved[side] = peer; }, complete() {},
            failed(reason) {
                failures.push(reason);
                if (failures.length === 2) bothFailed.resolve();
                changed();
            }
        }));
    }
    const [issuer, standby, scanner] = wire.endpoints;
    return {
        wire, issuer, standby, scanner, requestRelay, retrying, failures, bothFailed: bothFailed.promise,
        async advance(ms: number, openings = 1) {
            const count = wire.endpoints.length + openings;
            const ready = Promise.withResolvers<void>();
            changed = () => { if (wire.endpoints.length >= count || failures.length) ready.resolve(); };
            jest.advanceTimersByTime(ms);
            await ready.promise;
            expect(failures).toEqual([]);
            return wire.endpoints.at(-1)!;
        },
        async approve() {
            await wire.handshake();
            expect(invitations).toHaveLength(1);
            expect(codes[0]).toHaveLength(10);
            expect(codes[1]).toBe(codes[0]);
            expect(saved).toHaveLength(0);
            await jobs[0].accept!();
            await wire.drain();
            jest.advanceTimersByTime(2_000);
            expect(saved[0].secret).toBe(saved[1].secret);
            expect(failures).toEqual([]);
        },
        expectStopped(openings: number, requests: number) {
            expect(failures).toEqual(['peer', 'peer']);
            jest.advanceTimersByTime(600_000);
            expect(wire.endpoints).toHaveLength(openings);
            expect(wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
            expect(requestRelay).toHaveBeenCalledTimes(requests);
            expect(invitations).toHaveLength(1);
            expect(codes).toEqual([]);
            expect(saved).toEqual([]);
        },
        [Symbol.dispose]() {
            jobs.forEach(job => job.stop());
            grant.revoke();
        }
    };
}

test('allowing relay on both sides never requests TURN when discovery is silent', async () => {
    using trial = await pairingTrial();
    const retry = await trial.advance(12_000);
    expect(retry.mode).toBe('bundled');
    expect(trial.retrying.mock.calls).toEqual([[1, undefined]]);
    jest.advanceTimersByTime(45_000);
    expect(trial.failures).toEqual(['timeout']);
    expect(trial.issuer.closed).toBe(false);
    jest.advanceTimersByTime(600_000);
    expect(trial.failures).toEqual(['timeout', 'expired']);
    expect(trial.requestRelay).not.toHaveBeenCalled();
    expect(trial.wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
});

test('a direct pairing just before the deadline cancels both relay timers', async () => {
    using trial = await pairingTrial();
    trial.issuer.events.negotiating!();
    trial.scanner.events.negotiating!();
    jest.advanceTimersByTime(3_999);
    await trial.approve();
    expect(trial.requestRelay).not.toHaveBeenCalled();
    expect(trial.retrying).not.toHaveBeenCalled();
});

test('an answerer gets four seconds after a slow local answer before switching to TURN', async () => {
    using trial = await pairingTrial();
    const answer = Promise.withResolvers<void>();
    trial.issuer.events.negotiating!(answer.promise);
    jest.advanceTimersByTime(5_000);
    expect(trial.issuer.closed).toBe(false);
    answer.resolve();
    await answer.promise;
    trial.scanner.events.negotiating!();
    jest.advanceTimersByTime(3_999);
    expect(trial.requestRelay).not.toHaveBeenCalled();
    await trial.advance(1, 2);
    expect(trial.requestRelay).toHaveBeenCalledTimes(2);
    await trial.approve();
});

test('a stalled bundled answer cannot postpone fallback indefinitely or reset the deadline', async () => {
    using trial = await pairingTrial();
    await trial.advance(12_000);
    const answer = Promise.withResolvers<void>();
    trial.standby.events.negotiating!(answer.promise);
    jest.advanceTimersByTime(18_999);
    expect(trial.requestRelay).not.toHaveBeenCalled();
    answer.resolve();
    await answer.promise;
    await trial.advance(1);
    expect(trial.requestRelay).toHaveBeenCalledTimes(1);
});

test('cancelling while gathering a local answer discards late completion and the guard', async () => {
    const trial = await pairingTrial();
    const answer = Promise.withResolvers<void>();
    trial.issuer.events.negotiating!(answer.promise);
    trial[Symbol.dispose]();
    answer.resolve();
    await answer.promise;
    jest.advanceTimersByTime(60_000);
    expect(trial.requestRelay).not.toHaveBeenCalled();
    expect(trial.retrying).not.toHaveBeenCalled();
    expect(trial.failures).toEqual([]);
});

test('a late answer after explicit peer failure cannot replace the relay deadline', async () => {
    using trial = await pairingTrial();
    const answer = Promise.withResolvers<void>();
    trial.scanner.events.negotiating!(answer.promise);
    trial.scanner.events.unreachable!('peer');
    expect(trial.requestRelay).toHaveBeenCalledTimes(1);
    const relay = await trial.advance(0);
    answer.resolve();
    await answer.promise;
    const retry = await trial.advance(45_000);
    expect(relay.closed).toBe(true);
    expect(retry.mode).toBe('bundled');
    expect(trial.requestRelay).toHaveBeenCalledTimes(1);
});

test.each(['issuer', 'scanner'] as const)('a direct-only %s keeps its own policy when the other side allows TURN', async side => {
    using trial = await pairingTrial(side);
    trial.issuer.events.negotiating!();
    trial.scanner.events.negotiating!();
    const relayed = await trial.advance(4_000);
    expect(relayed.address.turn).toBeDefined();
    expect(trial[side].closed).toBe(false);
    expect(trial.requestRelay).toHaveBeenCalledTimes(1);
    expect(trial.retrying.mock.calls).toEqual([[side === 'issuer' ? 1 : 0, 'relay']]);
    expect(trial.failures).toEqual([]);
});

test('different fallback permissions still allow a direct connection and normal confirmation', async () => {
    using trial = await pairingTrial('issuer');
    trial.issuer.events.negotiating!();
    trial.scanner.events.negotiating!();
    await trial.approve();
    expect(trial.requestRelay).not.toHaveBeenCalled();
});

test('an explicit peer failure switches immediately while the other side retains four seconds', async () => {
    using trial = await pairingTrial();
    const { issuer, scanner, requestRelay, retrying } = trial;
    issuer.events.negotiating!();
    scanner.events.negotiating!();
    issuer.events.unreachable!('peer');
    expect(requestRelay).toHaveBeenCalledTimes(1);
    expect(retrying.mock.calls).toEqual([[0, 'relay']]);
    await trial.advance(3_999);
    scanner.events.negotiating!();
    expect(requestRelay).toHaveBeenCalledTimes(1);
    await trial.advance(1);
    expect(requestRelay).toHaveBeenCalledTimes(2);
    expect(retrying.mock.calls).toEqual([[0, 'relay'], [1, 'relay']]);
    await trial.approve();
});

test.each(['scanner', 'issuer'])('pairing recovers when only the %s initially switches to TURN', async side => {
    using trial = await pairingTrial();
    const { issuer, standby, scanner, advance, failures } = trial;
    (side === 'scanner' ? scanner : issuer).events.negotiating!();
    const lone = await advance(pairingDirectMs);
    expect(lone.address.turn).toBeDefined();
    expect(trial.requestRelay).toHaveBeenCalledTimes(1);
    // The scanner either exhausts its lone TURN attempt or hears no reply to its original offer.
    const retry = await advance(side === 'scanner' ? 45_000 : 12_000 - pairingDirectMs);
    expect(retry.mode).toBe('bundled');
    expect(retry.address.room).toBe(standby.address.room);
    jest.advanceTimersByTime(10_000);
    standby.events.negotiating!();
    retry.events.negotiating!();
    await advance(pairingDirectMs, 2);
    // The first issuer deadline must not close an already negotiating replacement.
    if (side === 'issuer') jest.advanceTimersByTime(23_000);
    expect(failures).toEqual([]);
    expect(lone.closed).toBe(true);
    await trial.approve();
});

test('a second failed pairing relay ends the retry without a third room or an implicit approval', async () => {
    using trial = await pairingTrial();
    const { scanner, standby, advance } = trial;
    scanner.events.negotiating!();
    await advance(pairingDirectMs);
    const retry = await advance(45_000);
    standby.events.negotiating!();
    retry.events.negotiating!();
    await advance(pairingDirectMs, 2);
    jest.advanceTimersByTime(45_000);
    trial.expectStopped(7, 3);
});

test.each(['refused grant', 'matched ICE timeout'])('pairing stops after a %s without another relay attempt', async reason => {
    using trial = await pairingTrial();
    const { issuer, scanner, wire, requestRelay } = trial;
    const refused = reason === 'refused grant';
    if (refused) requestRelay.mockRejectedValue(Error('grant refused'));
    issuer.events.negotiating!();
    scanner.events.negotiating!();
    if (refused) {
        jest.advanceTimersByTime(pairingDirectMs);
        await trial.bothFailed;
    } else {
        await trial.advance(pairingDirectMs, 2);
        for (const side of wire.endpoints.slice(3)) {
            expect(side.address.turn).toBeDefined();
            side.events.negotiating!();
        }
        jest.advanceTimersByTime(45_000);
    }
    trial.expectStopped(refused ? 3 : 5, 2);
});

test('cancellation and the relay deadline each abort their own request and discard late grants', async () => {
    const grant = temporaryRelay();
    const signals: AbortSignal[] = [];
    let release!: (grant: TurnGrant) => void;
    const pending = new Promise<TurnGrant>(resolve => { release = resolve; });
    const { sessions, wire, failures } = await editors(signal => { signals.push(signal); return pending; });
    try {
        for (const entry of wire.endpoints) entry.events.negotiating!();
        jest.advanceTimersByTime(10_000);
        await sessions[0].close();
        expect(signals.map(signal => signal.aborted)).toEqual([true, false]);
        jest.advanceTimersByTime(45_000);
        expect(signals[1].aborted).toBe(true);
        expect(failures).toHaveLength(1);
        release(grant);
        await pending;
        expect(wire.endpoints).toHaveLength(2);
        expect(grant.signal.aborted).toBe(false);
    } finally {
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('closing during the old room’s leave prevents opening a replacement', async () => {
    const grant = temporaryRelay();
    const request = mock(async () => grant);
    const { sessions, wire, failures } = await editors(request);
    let release!: () => void;
    const first = wire.endpoints[0];
    first.leaving = new Promise<void>(resolve => { release = resolve; });
    try {
        first.events.negotiating!();
        first.events.unreachable!('peer');
        expect(first.closed).toBe(true);
        expect(request).toHaveBeenCalledTimes(1);
        const closing = sessions[0].close();
        release();
        await closing;
        expect(wire.endpoints).toHaveLength(2);
        expect(failures).toEqual([]);
    } finally {
        release();
        await Promise.all(sessions.map(session => session.close()));
        grant.revoke();
    }
});

test('a refused relay ends the attempt once without reopening the direct room', async () => {
    const refusal = Error('relay unavailable');
    const request = mock(async () => { throw refusal; });
    const { sessions, wire, failures, closed } = await editors(request);
    try {
        const first = wire.endpoints[0];
        first.events.negotiating!();
        first.events.unreachable!('peer');
        await closed;
        jest.advanceTimersByTime(90_000);
        expect(failures).toEqual([refusal]);
        expect(request).toHaveBeenCalledTimes(1);
        expect(wire.endpoints).toHaveLength(2);
    } finally { await Promise.all(sessions.map(session => session.close())); }
});
