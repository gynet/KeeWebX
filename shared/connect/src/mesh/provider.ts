import { check } from '@keewebx/crypto';
import { isMeshFillOrigin, readBody, readHeader, values, type MeshFillValues } from './protocol';
import { FillSession, type MeshFillEndpoint } from './session';
import { checkedLink, connectRoute, type ConnectLink } from './pair';
import type { ClientNetwork } from './profile';

export { isMeshFillOrigin, type MeshFillValues } from './protocol';
export { browserScope, isConnectLoginSite } from '@keewebx/p2p/pairing';
export { permitsLookupOrigin } from './query-contract';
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
type DirectOutcome = Outcome | 'presence';

class Provider extends FillSession<DirectOutcome> {
    private requestId?: string;
    private outcome?: DirectOutcome;
    private recheck?: () => void;
    private receipt?: 'expected' | 'received';
    private completion?: Promise<void>;

    constructor(private readonly host: MeshFillProvider, private readonly mode?: 'direct') {
        super(host, 'provider');
    }

    protected async ready() {}

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { operation, id } = readHeader(fields);
        if (this.requestId) {
            check(this.receipt === 'expected' && operation === 'ack' && id === this.requestId &&
                !bytes, 'unexpected receipt');
            this.receipt = 'received';
            return this.confirm(id);
        }
        this.requestId = id;
        if (operation === 'ping') {
            check(this.mode === 'direct' && !bytes, 'unexpected presence probe');
            return this.reply(id, 'presence');
        }
        check(operation === 'request', 'unexpected request');
        const [origin] = readBody(bytes, 1);
        check(isMeshFillOrigin(origin), 'invalid origin');
        const request = Object.freeze({ origin, id, peerKey: this.peerKey });
        // Keep processing cancellations and invalid duplicates while the user decides.
        void this.decide(request).catch(this.fail);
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
        await this.reply(id, approval ? 'sent' : 'denied', body);
    }

    private async reply(id: string, outcome: DirectOutcome, body?: string[]) {
        const operation = outcome === 'sent' ? 'fill' : outcome === 'presence' ? 'pong' : 'denied';
        await this.send(operation, id, body, () => {
            // A buffering transport can repeat this check before dispatch.
            check(!this.receipt || this.receipt === 'expected', 'premature receipt');
            this.recheck?.();
            this.receipt = 'expected';
        });
        this.outcome = outcome;
        await this.confirm(id);
    }
}

/** Completes after a signed receipt, which does not imply a successful form submission. */
export async function serveMeshFill(options: MeshFillProvider): Promise<Outcome> {
    const result = await new Provider(options).run();
    check(result !== 'presence', 'unexpected presence result');
    return result;
}

export interface DirectFillProvider extends ClientNetwork,
    Pick<MeshFillProvider, 'identity' | 'current' | 'allowOrigin' | 'approve' | 'timeoutMs'> {
    /** Original pair for the owner or a locally authorized providerLink for a Member. */
    readonly link: ConnectLink;
    readonly signal: AbortSignal;
}

/** Serve one presence probe or fill. A probe never invokes the vault adapter.
 * Every subsequent fill still requires a fresh session and approval. */
export async function serveDirectFill(host: DirectFillProvider) {
    const { identity, network, signal, transport, timeoutMs } = host;
    signal.throwIfAborted();
    const { publicKey } = identity;
    const link = checkedLink(host.link);
    const route = await connectRoute(link, network);
    return new Provider({ identity, signal, transport, route, timeoutMs, peerKey: link.clientKey,
        current: () => identity.publicKey === publicKey && host.current() === true,
        allowOrigin: origin => origin === link.origin && host.allowOrigin(origin) === true,
        approve: (request, active) => host.approve(request, active)
    }, 'direct').run();
}

export { connectRoute, type ConnectLink };
export { pairConnect, providerLink, isConnectBrowserRequest, temporaryConnectLink } from './pair';
export type { Network, PairTransport } from '@keewebx/p2p/transport';

export { issueFillGrant, verifyFillGrant, maxDelegationMs, type FillGrant, type MemberTarget } from './delegation';
export { sendControl, controlRoute, approvalRoute, sendDirectDirectory } from './query-channel';
export { serveMemberFill } from './member';
export { deliverGrant, receiveMemberGrant } from './grant-delivery';
