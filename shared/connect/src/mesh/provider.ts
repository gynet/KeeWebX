import { check } from '@keewebx/crypto';
import { isMeshFillOrigin, readBody, readHeader, values, type MeshFillValues } from './protocol';
import { FillSession, type MeshFillEndpoint } from './session';
import { checkedLink, connectRoute, type ConnectLink } from './pair';
import type { ClientNetwork } from './profile';

export { isMeshFillOrigin, type MeshFillValues } from './protocol';
export type { MeshFillEndpoint } from './session';

import type { MeshFillApproval, MeshFillRequest } from './approval-types';
export type { MeshFillApproval, MeshFillRequest } from './approval-types';

export interface MeshFillProvider extends MeshFillEndpoint {
    /** Apply the host policy to the exact origin. A peer signature cannot attest to a browser tab. */
    allowOrigin(origin: string): boolean;
    /** Prompt on the trusted device for this request only. Reject with null. */
    approve(request: MeshFillRequest, signal: AbortSignal): Promise<MeshFillApproval | null>;
}

type Outcome = 'sent' | 'denied';

class Provider extends FillSession<Outcome> {
    private request?: MeshFillRequest;
    private outcome?: Outcome;
    private recheck?: () => void;
    private receipt?: 'expected' | 'received';
    private completion?: Promise<void>;

    constructor(private readonly host: MeshFillProvider) {
        super(host, 'provider');
    }

    protected async ready() {}

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { operation, id } = readHeader(fields);
        if (this.request) {
            check(this.receipt === 'expected' && operation === 'ack' && id === this.request.id &&
                !bytes, 'unexpected receipt');
            this.receipt = 'received';
            return this.confirm(id);
        }
        check(operation === 'request', 'unexpected request');
        const [origin] = readBody(bytes, 1);
        check(isMeshFillOrigin(origin), 'invalid origin');
        this.request = Object.freeze({ origin, id, peerKey: this.peerKey });
        // Keep processing cancellations and invalid duplicates while the user decides.
        void this.decide(this.request).catch(this.fail);
    }

    protected override eof() {
        const { completion, outcome } = this;
        check(completion && outcome, 'missing receipt');
        // The client can verify done and close before its send settles here.
        void completion.then(() => this.finish(outcome)).catch(this.fail);
    }

    private async confirm(id: string) {
        // A signed receipt can arrive before the local send settles. Neither
        // event alone proves success, and a failed send must never release done.
        if (this.receipt !== 'received' || !this.outcome) return;
        this.guard();
        this.recheck?.();
        this.completion = this.send('done', id, undefined, this.recheck);
        await this.completion;
    }

    private async decide(request: MeshFillRequest) {
        const { id, origin } = request;
        const approval = this.host.allowOrigin(origin) === true && await this.host.approve(request, this.signal);
        this.guard();
        let body: string[] | undefined;
        if (approval) {
            this.recheck = () => {
                check(this.host.allowOrigin(origin) === true && approval.current() === true, 'grant expired');
            };
            this.recheck();
            const { username, password } = values(approval.read());
            body = [origin, username, password];
        }
        await this.send(approval ? 'fill' : 'denied', id, body, () => {
            // A buffering transport can repeat this check before dispatch.
            check(!this.receipt || this.receipt === 'expected', 'premature receipt');
            this.recheck?.();
            this.receipt = 'expected';
        });
        this.outcome = approval ? 'sent' : 'denied';
        await this.confirm(id);
    }
}

/** Completes after a signed receipt, which does not imply a successful form submission. */
export async function serveMeshFill(options: MeshFillProvider): Promise<Outcome> {
    return new Provider(options).run();
}

export interface DirectFillProvider extends ClientNetwork,
    Pick<MeshFillProvider, 'identity' | 'current' | 'allowOrigin' | 'approve' | 'timeoutMs'> {
    /** Original pair for the owner or a locally authorized providerLink for a Member. */
    readonly link: ConnectLink;
    readonly signal: AbortSignal;
}

/** Serve a single request. The vault adapter owns authorization, revocation
 * and lifetime. A second request requires a fresh session and approval. */
export async function serveDirectFill(host: DirectFillProvider) {
    const { identity, network, signal, transport, timeoutMs } = host;
    signal.throwIfAborted();
    const { publicKey } = identity;
    const link = checkedLink(host.link);
    const route = await connectRoute(link, network);
    return serveMeshFill({ identity, signal, transport, route, timeoutMs, peerKey: link.clientKey,
        current: () => identity.publicKey === publicKey && host.current() === true,
        allowOrigin: origin => origin === link.origin && host.allowOrigin(origin) === true,
        approve: (request, active) => host.approve(request, active)
    });
}

export { connectRoute, type ConnectLink };
export { pairConnect, providerLink, isConnectBrowserRequest, temporaryConnectLink } from './pair';
export type { Network, PairTransport } from '@keewebx/p2p/transport';

export { issueFillGrant, verifyFillGrant, maxDelegationMs, type FillGrant, type MemberTarget } from './delegation';
export { sendControl, controlRoute, approvalRoute, sendDirectDirectory } from './query-channel';
export { serveMemberFill } from './member';
export { deliverGrant, receiveMemberGrant } from './grant-delivery';
