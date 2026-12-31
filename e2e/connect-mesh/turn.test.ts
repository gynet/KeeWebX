import { expect, test } from 'bun:test';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { joinConnect, probeDirectProvider } from '../../shared/connect/src/mesh/client';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { pairConnect, sendDirectDirectory, serveDirectFill } from '../../shared/connect/src/mesh/provider';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { createTurnGrant, type Network, type PairTransport, type TurnGrant } from '../../shared/p2p/src/transport';
import { lookupOperations } from './lookup-operations';
import { openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';

// Only discovery, ICE and the grant issuer are simulated. The direct room
// exchanges descriptions but fails before sending a single protocol frame.
// The real Mesh fallback code must then derive an independent, matching room.
function restrictedNetwork() {
    const { transport: channel, endpoints, sent } = wire();
    const grants: TurnGrant[] = [];
    const directRooms = new Set<string>();
    const relayed: string[] = [];
    let stall = false;
    const transport: PairTransport = {
        open(route, events, mode) {
            if (route.turn) {
                if (!grants.includes(route.turn) || directRooms.has(route.room)) throw Error('Invalid TURN route');
                relayed.push(route.room);
                // An adapter reports close only after its local port has been retired.
                const port = channel.open(route, {
                    ...events,
                    closed(error) { void port.close(); events.closed(error); }
                }, mode);
                return { ...port, connectionPath: 'relay' };
            }
            directRooms.add(route.room);
            return channel.open(route, {
                ...events,
                // A blocked direct path cannot signal a close to its peer. Each
                // endpoint must enter fallback on its own timer or ICE error.
                closed() {},
                async connected() {
                    events.negotiating?.();
                    if (!stall) events.unreachable?.('peer');
                }
            }, mode);
        }
    };
    const network: Network = {
        relays: ['wss://discovery.example.test'], stun: [],
        async requestRelay(signal) {
            signal.throwIfAborted();
            const grant = createTurnGrant({
                kind: 'keewebx', url: 'turns:relay.example.test:443?transport=tcp',
                username: nonce(), credential: nonce(), expiresAt: Date.now() + 120_000
            });
            grants.push(grant);
            return grant;
        }
    };
    return {
        transport, network, grants, relayed, sent,
        stallDirect(value: boolean) { stall = value; },
        close() {
            for (const grant of grants) grant.revoke();
            expect(endpoints.every(port => port.closed)).toBe(true);
        }
    };
}

for (const displays of ['owner', 'browser']) {
    test('Connect over Mesh TURN from ' + displays + ' QR through presence, directory and single-account fill', async () => {
        const channel = restrictedNetwork();
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const [owner, db] = await Promise.all([generateIdentity().then(identity), openDemoVault(origin)]);
        const qr = Promise.withResolvers<string>();
        const codes: string[] = [];
        const common = { ...channel, origin, signal, async confirm(code: string) { codes.push(code); return true; } };
        const admit = (browserRequest?: string) => pairConnect({
            ...common, identity: owner, invite: qr.resolve,
            intent: { networkId: nonce(), name: 'Test phone', temporary: true, browserRequest }
        });
        const approvals: string[] = [], delivered: unknown[] = [];
        try {
            const showing = displays === 'owner' ? admit() : undefined;
            const browser = joinConnect({ ...common, ...(showing ? { invitation: await qr.promise } :
                { temporary: true, showRequest: qr.resolve }) });
            const [link, profile] = await Promise.all([showing ?? admit(await qr.promise), browser]);
            expect(codes).toEqual([expect.stringMatching(/^[0-9A-F]{10}$/), codes[0]]);
            expect(link).toEqual(profile.link);
            expect(channel.grants).toHaveLength(2); // Neither the passive listener nor the idle retry asks for a grant.
            expect(channel.relayed).toHaveLength(2);
            expect(await qr.promise).not.toContain('relay.example.test');

            // On one run the firewall silently drops traffic, so the interactive
            // fallback timer must fire before the ordinary ten-second Mesh window.
            channel.stallDirect(displays === 'owner');
            const probing = AbortSignal.any([signal, AbortSignal.timeout(8500)]);
            const probe = serveDirectFill({
                ...channel, signal: probing, identity: owner, link, current: () => !probing.aborted,
                allowOrigin: () => false, async approve() { throw Error('Probe requested a login'); }
            });
            expect(await Promise.all([probe, probeDirectProvider(channel, profile, probing, owner.publicKey)]))
                .toEqual(['presence', undefined]);
            channel.stallDirect(false);
            expect(channel.sent).toContain('pong');

            const operations = lookupOperations(channel.transport);
            const discovery = new ConnectDiscovery({
                ...channel, profile, signal, origin, providers: [], current: () => !signal.aborted, onChange() {},
                async deliver(fields) { delivered.push(fields); }
            });
            const provider = serveKdbxLookup({
                ...channel,
                async lookup(admission: string, active: AbortSignal) {
                    if (admission !== link.admission) throw Error('Unexpected admission');
                    return { identity: owner, link, files: [{ db }], signal: active,
                        current: () => !active.aborted, async verify() { active.throwIfAborted(); } };
                }
            }, link.admission, signal, {
                name: () => 'Test vault',
                async confirm(review) { approvals.push(review.title); return displays === 'owner'; }
            });
            try {
                await Promise.all([sendDirectDirectory(channel, owner, link, [owner.publicKey], signal), discovery.refresh()]);
                expect(discovery.snapshot.accounts).toHaveLength(1);
                expect(discovery.snapshot.sources.map(source => source.path)).toEqual(['relay']);
                expect(operations.filter(op => op === 'query' || op === 'select')).toEqual(['query']);
                expect(approvals).toEqual([]);
                expect(delivered).toEqual([]);
                const account = discovery.snapshot.accounts[0];
                const [, outcome] = await Promise.all([provider, discovery.requestAccount(account, account.sources[0])]);
                const allowed = displays === 'owner';
                expect(outcome).toBe(allowed ? 'filled' : 'denied');
                expect(operations.filter(op => op === 'query' || op === 'select')).toEqual(['query', 'select']);
                expect(approvals).toEqual(['Demo login']);
                expect(delivered).toEqual(allowed ? [{ username: 'demo@example.test', password: 'demo-only-123' }] : []);
                // Pairing, presence, directory and lookup each use a separate channel.
                expect(new Set(channel.relayed).size).toBe(4);
                expect(channel.relayed).toHaveLength(8);
            } finally {
                discovery.close();
                controller.abort();
                await provider.catch(() => {});
            }
        } finally {
            controller.abort();
            channel.close();
        }
    }, 20_000);
}

test('TURN grant failure during QR negotiation never reaches confirmation or authorizes a browser', async () => {
    const channel = restrictedNetwork();
    const signal = AbortSignal.timeout(5000);
    const owner = await identity(await generateIdentity());
    const qr = Promise.withResolvers<string>();
    let prompts = 0, admissions = 0, requests = 0;
    const network = {
        ...channel.network,
        async requestRelay() { requests++; throw Error('Grant unavailable'); }
    };
    const common = { transport: channel.transport, network, signal, origin, async confirm() { prompts++; return true; } };
    try {
        const invite = pairConnect({ ...common, identity: owner, invite: qr.resolve,
            intent: { networkId: nonce(), name: 'Test phone', temporary: true },
            async prepareAdmission() { admissions++; } });
        const invitation = await qr.promise;
        expect(requests).toBe(0);
        const browser = joinConnect({ ...common, invitation });
        const results = await Promise.allSettled([invite, browser]);
        expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
        expect(signal.aborted).toBe(false);
        expect(requests).toBeGreaterThan(0);
        expect([prompts, admissions]).toEqual([0, 0]);
        expect(channel.relayed).toEqual([]);
        expect(channel.sent).toEqual([]);
    } finally { channel.close(); }
}, 10_000);
