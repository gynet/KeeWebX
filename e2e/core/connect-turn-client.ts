import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { joinConnect, receiveDirectDirectory, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { pairConnect, type ConnectLink } from '../../shared/connect/src/mesh/provider';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { serveLookup } from '../../shared/connect/src/mesh/lookup-provider';
import { queryProtocol } from '../../shared/connect/src/mesh/query-contract';
import { fillDeadline } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { temporaryBrowserTransport, trystero } from '../../shared/p2p/src/browser/trystero';
import { createTurnGrant, type Network, type PairTransport, type TurnInput } from '../../shared/p2p/src/transport';
import { serveDirectories } from '../../extensions/connect/app/mesh/directory';

function fixture(client: boolean, grant: TurnInput) {
    const signal = new AbortController().signal;
    const real = client ? temporaryBrowserTransport() : trystero;
    const receipts = { saved: 0, directory: 0, ok: 0, ack: 0, done: 0 };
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
            const channel = real.open(route.turn ? { ...route, turn: createTurnGrant(grant) } : route, events, mode);
            const send = channel.send;
            channel.send = async (frame, ...rest) => {
                const path = channel.connectionPath;
                await send(frame, ...rest);
                // Count only signed application frames sent over a verified relay.
                if (frame[0] !== 'data' || path !== 'relay') return;
                const op = frame[3] === queryProtocol ? frame[4] : frame[3];
                if (op === 'saved' || op === 'directory' || op === 'ok' || op === 'ack' || op === 'done') receipts[op]++;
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
    return {
        receipts, read,
        get reads() { return reads; },
        get deliveries() { return deliveries; },
        get invitation() { return invitation; },
        async owner() {
            owner = await identity(await generateIdentity());
            link = await pairConnect({ ...common, identity: owner,
                intent: { networkId: nonce(), temporary: true, name: 'Device' },
                invite(text) { invitation = text; }, prepareAdmission: async () => {} });
            const providers = [owner.publicKey];
            await serveDirectories({ ...common, identity: owner, owner: true, clients: [link], providers,
                verify: async () => {}, updateProviders: async () => providers }, signal, () => true);
        },
        async join(text: string) {
            profile = await joinConnect({ ...common, invitation: text });
            return read();
        },
        serve() {
            return serveLookup({ ...common, identity: owner, link, adapter: {
                origin: common.origin, signal, current, allowsMetadata: current,
                async verify() { if (!current()) throw Error('Inactive grant'); },
                async find(request) {
                    if (request.origin !== link.origin) return [];
                    return [{
                        metadata: { title: 'Test login', vaultName: 'Test', username: sample.username,
                            entryRef: nonce(), vaultRef: nonce(), versionRef: nonce() },
                        async approve(_request, active) {
                            const button = document.createElement('button');
                            button.textContent = 'Approve one fill';
                            document.body.append(button);
                            const approved = await new Promise<boolean>(resolve => {
                                button.onclick = event => resolve(event.isTrusted);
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
            const discovery = new ConnectDiscovery({ ...common, profile, providers: keys, current,
                lifetimeMs: fillDeadline, onChange() {},
                async deliver(fields, active) {
                    active.throwIfAborted();
                    if (fields.username !== sample.username || fields.password !== sample.password) throw Error('Wrong login');
                    deliveries++;
                }
            });
            try {
                await discovery.refresh();
                const { accounts, sources } = discovery.snapshot;
                if (accounts.length !== 1 || sources[0]?.path !== 'relay') throw Error('Missing relayed account');
                return await discovery.requestAccount(accounts[0], accounts[0].sources[0]);
            } finally { discovery.close(); }
        }
    };
}

declare global {
    interface Window {
        connectTurnFixture: typeof fixture;
        connectTurn: ReturnType<typeof fixture>;
    }
}

window.connectTurnFixture = fixture;
