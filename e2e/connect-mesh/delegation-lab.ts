import { ConnectQueryService } from '../../companions/headless/src/connect-query';
import { generateIdentity, identity, nonce, type Identity } from '../../shared/crypto/src';
import { vaultMembership, type SignedMembership, type VaultMember } from '../../shared/mesh/src/membership';
import { receiveRoster } from '../../shared/mesh/src/roster-delivery';
import type { PairTransport } from '../../shared/p2p/src/transport';
import type { loopback } from './loopback';

export interface LabPins {
    networkId: string;
    ownerKey: string;
    vaultId: string;
    vaultOwnerKey: string;
}
export interface LabProof extends Pick<VaultMember, 'deviceId' | 'proof'> {}
export interface MemberSetup { roster: string; membership: SignedMembership }

function deferred<T>() {
    let send!: (value: T) => void;
    const receive = new Promise<T>(resolve => { send = resolve; });
    return { send, receive };
}

// Bootstrap only the two synthetic pairings. Each endpoint generates its own
// non-extractable identity. The Connect invitation, grant, withdrawal and fill
// never travel over this setup interface.
export class DelegationLab {
    private readonly lifetime = new AbortController();
    private readonly proof = deferred<LabProof>();
    private readonly setup = deferred<MemberSetup>();
    private readonly nodeSecret = nonce();
    private readonly memberSecret = nonce();
    private claimed = false;
    private installed = false;
    readonly stats = { query: 0, forward: 0 };

    private constructor(private readonly native: Awaited<ReturnType<typeof loopback>>,
        private readonly pins: LabPins, private readonly local: Identity) {}

    static async create(native: Awaited<ReturnType<typeof loopback>>, pins: LabPins) {
        return new DelegationLab(native, pins, await identity(await generateIdentity()));
    }

    close() { this.lifetime.abort(); }

    async ownerPair() {
        const { vaultId, vaultOwnerKey } = this.pins;
        const node = await vaultMembership(vaultId, vaultOwnerKey, null).prove(this.local);
        return { node, nodeSecret: this.nodeSecret, memberSecret: this.memberSecret };
    }

    async fixture(role: 'member' | 'owner', path: string, request: Request) {
        if (role === 'member' && path === '/fixture/pins' && !this.claimed) {
            return { ...this.pins, memberSecret: this.memberSecret };
        }
        const data = await request.json();
        const { networkId, ownerKey } = this.pins;
        if (data.networkId !== networkId) throw Error('Stale lab');
        if (role === 'member' && path === '/fixture/member' && !this.claimed) {
            this.claimed = true;
            this.proof.send(data.member);
            return this.setup.receive;
        }
        if (role === 'owner' && path === '/fixture/proof') return this.proof.receive;
        if (role !== 'owner' || path !== '/fixture/roster' || this.installed || !this.claimed) {
            throw Error('Unexpected fixture request');
        }
        this.installed = true;
        const owner = { networkId, ownerKey, key: ownerKey, secret: this.nodeSecret, roster: true } as const;
        const directory = await receiveRoster(owner, this.local.publicKey, owner, [owner], undefined, data.node);
        if (!directory || directory.removed) throw Error('Missing Headless introduction');
        const { signal } = this.lifetime;
        await ConnectQueryService.start({
            network: this.native.network, transport: this.observedTransport(),
            local: this.local, owner, ...directory, signal, current: () => signal.throwIfAborted()
        });
        this.setup.send({ roster: data.member, membership: data.membership });
        return true;
    }

    // Count data-channel operations only. Never keep request bodies, credentials or IDs.
    private observedTransport(): PairTransport {
        const { stats, native } = this;
        return {
            open(route, events, mode) {
                const channel = native.transport.open(route, {
                    ...events,
                    async message(frame, bytes) {
                        await events.message(frame, bytes);
                        if (Array.isArray(frame) && frame[0] === 'data' && frame[3] === 'query') stats.query++;
                    }
                }, mode);
                return {
                    close: () => channel.close(),
                    async send(frame, bytes, check) {
                        await channel.send(frame, bytes, check);
                        if (frame[0] === 'data' && frame[3] === 'approve') stats.forward++;
                    }
                };
            }
        };
    }
}
