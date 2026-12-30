import type { Kdbx } from 'kdbxweb';
import { ConnectMembers, type ConnectDirectory, type ConnectLease, type ConnectMember } from '@keewebx/mesh/connect';
import {
    connectRoute, pairConnect, type ConnectLink, type MeshFillEndpoint, type Network, type PairTransport
} from '@keewebx/connect-sdk/mesh/provider';
import type { ApprovalHost } from './approval';
import { KdbxFillSource } from './kdbx';
import { serveAppFill } from './provider';

export interface ConnectVaultHost {
    readonly transport: PairTransport;
    readonly network: Network;
    readonly identity: MeshFillEndpoint['identity'];
    /** Abort on lock, vault close, loss of permission or change of active Mesh profile. */
    readonly signal: AbortSignal;
    directory(): ConnectDirectory;
    /** Check the persisted membership against this session. Reject on change or read failure. */
    verifyDirectory(): Promise<void>;
    /** Return only the selected database while the user permits serving this particular vault. */
    database(): Kdbx | undefined;
    confirm: ApprovalHost['confirm'];
}

interface Invitation {
    invite(text: string): void;
    confirm(code: string, signal: AbortSignal): Promise<boolean>;
}

interface Registration {
    readonly link: ConnectLink;
    readonly lease: ConnectLease;
    readonly source: KdbxFillSource;
    busy: boolean;
}

/** One owner-hosted, explicitly selected, unlocked vault. No storage or sync authority.
 * The client cannot specify a vault, an entry ID, a search expression or a list of fields.
 */
export class ConnectVaultOwner {
    private readonly members: ConnectMembers;
    private readonly registrations = new Map<string, Registration>();
    private readonly lifetime = new AbortController();
    private readonly selected: WeakSet<Kdbx>;

    constructor(private readonly host: ConnectVaultHost) {
        host.signal.throwIfAborted();
        const db = host.database();
        if (!db) throw Error('Unlock the selected database first');
        this.selected = new WeakSet([db]);
        this.members = new ConnectMembers(host.identity, () => host.directory());
        host.signal.addEventListener('abort', this.close, { once: true });
    }

    private readonly database = () => {
        if (this.lifetime.signal.aborted || this.host.signal.aborted) return;
        const db = this.host.database();
        if (db && this.selected.has(db)) return db;
        this.close();
    };

    private async revalidate(signal: AbortSignal) {
        signal.throwIfAborted();
        try {
            await this.host.verifyDirectory();
        } catch {
            this.close();
            throw Error('Mesh profile unavailable');
        }
        signal.throwIfAborted();
        if (!this.database()) throw Error('Vault unavailable');
    }

    async invite(origin: string, callbacks: Invitation, signal: AbortSignal): Promise<ConnectMember> {
        const { transport, network, identity } = this.host;
        const active = AbortSignal.any([signal, this.lifetime.signal]);
        active.throwIfAborted();
        const source = new KdbxFillSource(this.database, origin);
        let lease: ConnectLease | undefined;
        try {
            const link = await pairConnect({
                transport, network, identity, signal: active, origin, intent: { networkId: this.members.networkId },
                invite: text => callbacks.invite(text),
                confirm: async (code, current) => !!this.database() && await callbacks.confirm(code, current),
                prepareAdmission: async (candidate, pairing) => {
                    // Sign before the scanner saves its profile. Do not serve until both receipts arrive.
                    await this.revalidate(pairing);
                    const reserved = await this.members.admit(candidate, pairing);
                    if (pairing.aborted || !this.database() || !reserved.permits(candidate.clientKey, origin)) {
                        this.members.revoke(reserved.member);
                        throw Error('Connect admission expired');
                    }
                    lease = reserved;
                }
            });
            if (active.aborted || !this.database() || !lease?.permits(link.clientKey, origin)) {
                throw Error('Connect admission expired');
            }
            this.registrations.set(link.clientKey, { lease, source, link, busy: false });
            lease.signal.addEventListener('abort', () => this.registrations.delete(link.clientKey), { once: true });
            return lease.member;
        } catch (error) {
            if (lease) this.members.revoke(lease.member);
            throw error;
        }
    }

    async serve(member: ConnectMember, signal: AbortSignal): Promise<'sent' | 'denied'> {
        const registration = this.registrations.get(member.clientKey);
        if (!registration || registration.lease.member !== member || registration.busy) {
            throw Error('Connect member unavailable');
        }
        const { lease, link, source } = registration;
        const active = AbortSignal.any([signal, lease.signal, this.lifetime.signal]);
        const current = () => !active.aborted && !!this.database() && lease.permits(link.clientKey, link.origin);
        registration.busy = true;
        try {
            if (!current()) throw Error('Connect grant expired');
            const { transport, network, identity } = this.host;
            const route = await connectRoute(link, network);
            return await serveAppFill({
                transport, route, identity, peerKey: link.clientKey, current, signal: active
            }, {
                epoch: () => Number(!current()),
                permits: (peer, site) => current() && lease.permits(peer, site),
                select: site => source.select(site),
                confirm: async (request, entry, cancel) => {
                    await this.revalidate(cancel);
                    if (!current() || !await this.host.confirm(request, entry, cancel)) return false;
                    // Another tab can leave or transfer the network while the prompt is open.
                    await this.revalidate(cancel);
                    return current();
                },
                read: pin => source.read(pin)
            });
        } finally {
            registration.busy = false;
        }
    }

    revoke(member: ConnectMember) {
        return this.members.revoke(member);
    }

    readonly close = () => {
        if (this.lifetime.signal.aborted) return;
        this.host.signal.removeEventListener('abort', this.close);
        this.lifetime.abort();
        this.members.close();
        this.registrations.clear();
    };
}
