import { check } from '@keewebx/crypto';
import { isMeshFillOrigin, readBody, readHeader, values, type MeshFillValues } from './protocol';
import { FillSession, type MeshFillEndpoint } from './session';

export { isMeshFillOrigin, type MeshFillValues } from './protocol';
export type { MeshFillEndpoint } from './session';

export interface MeshFillRequest {
    readonly id: string;
    readonly origin: string;
    readonly peerKey: string;
}

export interface MeshFillApproval {
    /** Revalidate exactly this site, selected entry, revision and permission. */
    current(): boolean;
    read(): MeshFillValues;
}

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
    private awaitingClose = false;

    constructor(private readonly host: MeshFillProvider) {
        super(host, 'provider');
    }

    protected async ready() {}

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { operation, id } = readHeader(fields);
        if (this.request) {
            check(this.outcome && !this.awaitingClose && operation === 'ack' && id === this.request.id &&
                !bytes, 'unexpected receipt');
            this.recheck?.();
            await this.send('done', id, undefined, this.recheck);
            // The client closes after verifying done. A local close could overtake it.
            this.awaitingClose = true;
            return;
        }
        check(operation === 'request', 'unexpected request');
        const [origin] = readBody(bytes, 1);
        check(isMeshFillOrigin(origin), 'invalid origin');
        this.request = Object.freeze({ origin, id, peerKey: this.peerKey });
        // Keep processing cancellations and invalid duplicates while the user decides.
        void this.decide(this.request).catch(this.fail);
    }

    protected override eof() {
        check(this.awaitingClose && this.outcome, 'missing receipt');
        this.finish(this.outcome);
    }

    private async decide(request: MeshFillRequest) {
        const { id, origin } = request;
        const approval = this.host.allowOrigin(origin) === true && await this.host.approve(request, this.signal);
        this.guard();
        if (!approval) {
            await this.send('denied', id);
            this.outcome = 'denied';
            return;
        }
        this.recheck = () => {
            check(this.host.allowOrigin(origin) === true && approval.current() === true, 'grant expired');
        };
        this.recheck();
        const { username, password } = values(approval.read());
        await this.send('fill', id, [origin, username, password], this.recheck);
        this.outcome = 'sent';
    }
}

/** Completes after a signed receipt, which does not imply a successful form submission. */
export async function serveMeshFill(options: MeshFillProvider): Promise<Outcome> {
    return new Provider(options).run();
}

export { pairConnect, connectRoute, type ConnectLink } from './pair';
export type { Network, PairTransport } from '@keewebx/p2p/transport';
