import type { HeadlessPush } from './web-push';
import { check, isDigest, type Identity } from '@keewebx/crypto';
import { verifyDeviceRoster, type DeviceRoster, type RosterPeer } from '@keewebx/mesh';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import {
    approvalRoute, controlRoute, forwardRequest, queryRoute, receiveControl, serveRequest,
    validUntil, verifyFillGrant, verifyRequest, verifyReply, type Command, type FillGrant
} from '@keewebx/connect-sdk/mesh/headless';

interface Options {
    push?: HeadlessPush;
    network: Network;
    transport: PairTransport;
    local: Identity;
    owner: RosterPeer;
    roster: DeviceRoster;
    devices: readonly RosterPeer[];
    signal: AbortSignal;
    current(): void;
}

function rest(signal: AbortSignal) {
    return new Promise<void>(resolve => {
        if (signal.aborted) return resolve();
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, 250);
        signal.addEventListener('abort', done, { once: true });
    });
}

/** One explicitly enabled, live roster. No vault store, KDBX keys or plaintext APIs.
 * Only the pinned owner channel can install or cancel a grant. A grant permits one
 * attempt with fresh approval. Interruption after acceptance consumes that attempt.
 */
export class ConnectQueryService {
    private readonly pending = new Map<string, AbortController>();
    private readonly used = new Map<string, number>();
    private readonly lifetime = new AbortController();
    private readonly signal: AbortSignal;

    private constructor(private readonly options: Options) {
        this.signal = AbortSignal.any([options.signal, this.lifetime.signal]);
    }

    static async start(options: Options) {
        const { owner, local } = options;
        check(owner.roster && owner.ownerKey === owner.key && owner.networkId && isDigest(owner.secret),
            'paired network owner required');
        const roster = await verifyDeviceRoster(options.roster, { ownerKey: owner.key, networkId: owner.networkId });
        check(roster.members.some(m => m.kind === 'headless' && m.key === local.publicKey), 'unregistered Headless');
        const service = new ConnectQueryService({ ...options, roster });
        const route = await controlRoute(options.network, roster.networkId, owner.key, local.publicKey, owner.secret);
        check(service.current(), 'profile unavailable');
        void service.listen(route);
        return service;
    }

    close() {
        this.lifetime.abort();
        this.pending.clear();
        this.used.clear();
    }

    private readonly current = () => {
        if (this.signal.aborted) return false;
        try {
            this.options.current();
            return true;
        } catch {
            this.close();
            return false;
        }
    };

    private async listen(route: Awaited<ReturnType<typeof controlRoute>>) {
        const { transport, local, owner } = this.options;
        while (this.current()) {
            try {
                await receiveControl({
                    transport, identity: local, route, peerKey: owner.key, current: this.current, signal: this.signal
                }, (command, signal) => this.handle(command, signal));
            } catch {
                // A malformed or interrupted Connect request must not stop backup service.
                await rest(this.signal);
            }
        }
    }

    private async handle(command: Command, signal: AbortSignal) {
        const { roster, local, devices } = this.options;
        if (command.op === 'revoke') {
            this.pending.get(command.id)?.abort();
            return;
        }
        const grant = await verifyFillGrant(command.grant, roster);
        const entry = roster.members.find(m => m.key === grant.memberKey && m.kind !== 'headless');
        const peer = devices.find(d => d.key === entry?.key && d.admission === entry?.admission);
        check(grant.nodeKey === local.publicKey && grant.rosterSignature === roster.signature &&
            !roster.members.some(m => m.key === grant.clientKey) && entry && peer &&
            peer.kind !== 'headless' && isDigest(peer.secret), 'invalid Connect scope');
        const route = await queryRoute(this.options.network, grant);
        const now = Date.now();
        for (const [id, until] of this.used) if (now >= until) this.used.delete(id);
        check(this.current() && !signal.aborted && now >= grant.issued && now < grant.expires &&
            !this.used.has(grant.id) && this.used.size < 1024 && this.pending.size < 16, 'grant unavailable');
        this.used.set(grant.id, grant.expires);
        const controller = new AbortController();
        this.pending.set(grant.id, controller);
        void this.waitForRequest(grant, controller, route, peer.secret);
    }

    private async waitForRequest(grant: FillGrant, controller: AbortController,
        route: Awaited<ReturnType<typeof queryRoute>>, secret: string) {
        const { local: identity, network, transport } = this.options;
        const signal = AbortSignal.any([this.signal, controller.signal]);
        const live = validUntil(grant.expires);
        const timeout = setTimeout(() => controller.abort(), Math.max(0, grant.expires - Date.now()));
        let claimed = false;
        let requestLive = () => true;
        const current = () => !signal.aborted && live() && this.current() && requestLive();
        try {
            while (!claimed && current()) {
                try {
                    await serveRequest({ identity, transport, route, signal, current, peerKey: grant.clientKey },
                        'query', async (request, session) => {
                            await verifyRequest(grant, request);
                            check(!claimed && current() && !session.aborted, 'expired query');
                            claimed = true;
                            requestLive = validUntil(request.expires);
                            const expires = AbortSignal.timeout(Math.max(0, request.expires - Date.now()));
                            const active = AbortSignal.any([signal, session, expires]);
                            // A wake only prompts the approving member. It cannot answer the request.
                            void this.options.push?.wake(grant.memberKey, grant.rosterSignature, request.id, active)
                                .catch(() => {});
                            const reply = await forwardRequest({
                                identity, transport, current, peerKey: grant.memberKey,
                                route: await approvalRoute(network, grant, secret),
                                signal: active
                            }, 'approve', request);
                            return verifyReply(grant, request, reply);
                        });
                } catch {
                    if (!claimed) await rest(signal);
                }
            }
        } finally {
            clearTimeout(timeout);
            controller.abort();
            this.pending.delete(grant.id);
        }
    }
}
