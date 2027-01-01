import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { joinConnect, receiveDirectDirectory, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { pairConnect, providerLink, type ConnectLink } from '../../shared/connect/src/mesh/provider';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { serveLookup } from '../../shared/connect/src/mesh/lookup-provider';
import { queryProtocol } from '../../shared/connect/src/mesh/query-contract';
import { fillDeadline } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { temporaryBrowserTransport as browserTransport, trystero } from '../../shared/p2p/src/browser/trystero';
import { createTurnGrant, type Network, type PairTransport, type TurnInput } from '../../shared/p2p/src/transport';
import { serveDirectories } from '../../extensions/connect/app/mesh/directory';

function fixture(client: boolean, grant: TurnInput, expectedPath: 'relay' | 'direct' = 'relay') {
    const signal = new AbortController().signal;
    const real = client ? browserTransport() : trystero;
    const receipts = { saved: 0, directory: 0, ok: 0, ack: 0, done: 0, ready: 0, query: 0, select: 0 };
    // Share a time base across the two isolated local contexts. Keep Playwright
    // polling and the time spent waiting for a human out of both measurements.
    const now = () => performance.timeOrigin + performance.now();
    const timings = { find: 0, visible: 0, click: 0, filled: 0 };
    let opened = 0, directFrames = 0;
    const network: Network = {
        relays: ['wss://relay.example.test'], stun: [],
        async requestRelay(active) {
            active.throwIfAborted();
            // The hosted route requires a TLS URL on port 443. Only its room derivation
            // uses this placeholder. The WebRTC adapter below gets local coturn instead.
            return createTurnGrant({ ...grant, kind: 'keewebx', expiresAt: Date.now() + 120_000,
                url: 'turns:127.0.0.1:443?transport=tcp' });
        }
    };
    const transport: PairTransport = {
        discovery: real.discovery,
        open(route, events, mode) {
            opened++;
            route = { ...route, relays: network.relays };
            const channel = real.open(route.turn ? { ...route, turn: createTurnGrant(grant) } : route, events, mode);
            const send = channel.send;
            channel.send = async (frame, ...rest) => {
                const path = channel.connectionPath;
                await send(frame, ...rest);
                if (!route.turn || path === 'direct') directFrames++;
                // Count only signed application frames sent over the verified path.
                if (frame[0] !== 'data' || path !== expectedPath) return;
                const op = frame[3] === queryProtocol ? frame[4] : frame[3];
                if (Object.hasOwn(receipts, op)) receipts[op as keyof typeof receipts]++;
            };
            return channel;
        }
    };
    const common = { network, transport, signal, origin: location.origin, confirm: async () => true };
    let owner: Awaited<ReturnType<typeof identity>>;
    let link: ConnectLink;
    let profile: ConnectProfile;
    let keys: string[] = [];
    let invitation = '';
    const sample = { username: 'synthetic', password: 'demo-only' };
    let reads = 0, deliveries = 0;
    const current = () => !signal.aborted && location.origin === common.origin;
    async function read() {
        keys = await receiveDirectDirectory(common, profile, signal);
        return keys.length === 1 && keys[0] === profile.link.ownerKey;
    }
    function publish(providers: string[]) {
        return serveDirectories({ ...common, identity: owner, owner: true, clients: [link], providers,
            verify: async () => {}, updateProviders: async () => providers }, signal, () => true);
    }
    return {
        receipts, read, transport, network, timings,
        get opened() { return opened; },
        get directFrames() { return directFrames; },
        get reads() { return reads; },
        get deliveries() { return deliveries; },
        get invitation() { return invitation; },
        async owner(withDirectory = true) {
            owner = await identity(await generateIdentity());
            link = await pairConnect({ ...common, identity: owner,
                intent: { networkId: nonce(), temporary: true, name: 'Device' },
                invite(text) { invitation = text; }, prepareAdmission: async () => {} });
            if (withDirectory) await publish([owner.publicKey]);
        },
        async includeWaitingMember() {
            // The second provider authenticates but cannot finish its search.
            // Keep it pending until the browser explicitly stops the scan.
            const member = await identity(await generateIdentity());
            const pending = new AbortController();
            void serveLookup({ ...common, identity: member, link: await providerLink(link, member.publicKey), adapter: {
                origin: common.origin, signal: pending.signal, current, allowsMetadata: current,
                async verify() { pending.signal.throwIfAborted(); },
                find: () => new Promise(resolve => pending.signal.addEventListener('abort', () => resolve([])))
            } }).then(() => pending.abort(), () => pending.abort());
            // A third key is registered but has no listener at all.
            const offline = await identity(await generateIdentity());
            await publish([owner.publicKey, member.publicKey, offline.publicKey]);
        },
        async join(text: string) {
            profile = await joinConnect({ ...common, invitation: text });
            return read();
        },
        serve() {
            const vaultRef = nonce(), head = nonce();
            return serveLookup({ ...common, identity: owner, link, adapter: {
                origin: common.origin, signal, current, allowsMetadata: current,
                async verify() { if (!current()) throw Error('Inactive grant'); },
                async versions() { return [{ vaultRef, head, ancestors: [], complete: true, superseded: false }]; },
                async find(request) {
                    if (request.origin !== link.origin) return [];
                    return [{
                        metadata: { title: 'Test login', vaultName: 'Test', username: sample.username,
                            entryRef: nonce(), vaultRef, versionRef: nonce() },
                        async approve(_request, active) {
                            const button = document.createElement('button');
                            button.textContent = 'Approve one fill';
                            document.body.append(button);
                            if (button.getClientRects().length) timings.visible = now();
                            const approved = await new Promise<boolean>(resolve => {
                                button.onclick = event => {
                                    timings.click = now();
                                    resolve(event.isTrusted);
                                };
                                active.addEventListener('abort', () => resolve(false), { once: true });
                            });
                            button.remove();
                            return approved ? { current, read() { reads++; return sample; } } : null;
                        }
                    }];
                }
            } });
        },
        async findAndSelect() {
            timings.find = now();
            const discovery = new ConnectDiscovery({ ...common, profile, providers: keys, current,
                lifetimeMs: fillDeadline, onChange() {},
                async deliver(fields, active) {
                    active.throwIfAborted();
                    if (fields.username !== sample.username || fields.password !== sample.password) throw Error('Wrong login');
                    deliveries++;
                    timings.filled = now();
                }
            });
            try {
                await discovery.refresh();
                const { accounts, sources } = discovery.snapshot;
                if (accounts.length !== 1 || sources[0]?.path !== expectedPath) throw Error('Missing account on expected path');
                return await discovery.requestAccount(accounts[0], accounts[0].sources[0]);
            } finally { discovery.close(); }
        }
    };
}

declare global {
    interface Window {
        loopbackGrant: TurnInput;
        connectTurnFixture: typeof fixture;
        connectTurn: ReturnType<typeof fixture>;
    }
}

window.connectTurnFixture = fixture;

// Test-only imports for the demo bundle. Keep grants and the TURN adapter
// in the same module graph so the real grant checks still run.
export function temporaryBrowserTransport() {
    window.connectTurn = fixture(true, window.loopbackGrant);
    return window.connectTurn.transport;
}

export const relayProvider = {
    create: () => ({
        request: (signal: AbortSignal) => window.connectTurn.network.requestRelay!(signal),
        close() {}
    })
};
