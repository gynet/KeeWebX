import { check, type Identity } from '@keewebx/crypto';
import { connect, type Session } from '@keewebx/p2p/session';
import type { PairTransport, Route } from '@keewebx/p2p/transport';
import { encodeBody, fillScope, protocol, type Operation } from './protocol';

/** Supply a dedicated Connect identity and route over a confidential PairTransport.
 * The host owns enrollment, peer pinning and the generation of local authorization.
 */
export interface MeshFillEndpoint {
    transport: PairTransport;
    route: Route;
    identity: Identity;
    peerKey: string;
    /** Synchronous check of the original authorization and document/vault generation. */
    current(): boolean;
    /** Abort on navigation, lock, revocation or dismissal. */
    signal?: AbortSignal;
    /** Whole exchange, including user approval. Default 60 seconds, maximum 120 seconds. */
    timeoutMs?: number;
    /** Scheduling hint only. A remote description is not proof of identity. */
    responding?(): void;
}

const pin = (key: unknown) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);

/** Single-use session. No pairing, catalog negotiation, sync or retries. */
export abstract class FillSession<T> {
    private readonly lifetime = new AbortController();
    protected readonly signal = this.lifetime.signal;
    protected readonly peerKey: string;
    private session?: Session;
    private timer?: ReturnType<typeof setTimeout>;
    private deadline = 0;
    private monotonicDeadline = 0;
    private lastWallTime = Date.now();
    private resolve!: (result: T) => void;
    private reject!: (error: Error) => void;

    constructor(private readonly endpoint: MeshFillEndpoint, private readonly role: 'client' | 'provider',
        private readonly purpose?: string, private readonly recoverUnansweredRelay = false) {
        this.peerKey = endpoint.peerKey;
    }

    run(): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            this.resolve = resolve;
            this.reject = reject;
            try {
                const { transport, route, identity, timeoutMs = 60_000, signal } = this.endpoint;
                const local = identity.publicKey;
                check(pin(local) && pin(this.peerKey) && local !== this.peerKey, 'invalid pin');
                check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120_000, 'invalid deadline');
                this.deadline = this.lastWallTime + timeoutMs;
                this.monotonicDeadline = performance.now() + timeoutMs;
                this.guard();
                signal?.addEventListener('abort', this.fail, { once: true });
                this.timer = setTimeout(this.fail, timeoutMs);
                const scope = this.purpose ?? (this.role === 'client' ?
                    fillScope(local, this.peerKey) : fillScope(this.peerKey, local));
                this.session = connect(transport, route, identity, scope, this.peerKey, {
                    fastFallback: true,
                    recoverUnansweredRelay: this.recoverUnansweredRelay,
                    negotiating: this.endpoint.responding,
                    connected: this.endpoint.responding,
                    check: () => this.guard(),
                    beforeHandshake: async () => this.guard(),
                    ready: async key => {
                        check(key === this.peerKey, 'invalid peer');
                        await this.ready();
                    },
                    message: async (fields, bytes) => {
                        try { await this.message(fields, bytes); }
                        catch { this.fail(); }
                    },
                    closed: error => {
                        if (error !== undefined) return this.fail();
                        try { this.eof(); }
                        catch { this.fail(); }
                    }
                });
            } catch { this.fail(); }
        });
    }

    protected abstract ready(): Promise<void>;
    protected get connectionPath() { return this.session?.connectionPath; }
    protected abstract message(fields: string[], bytes?: ArrayBuffer): Promise<void>;

    // A clean transport close by itself never authenticates a receipt.
    protected eof() { this.fail(); }

    protected sessionCurrent() {
        // Account for sleep, reject a backward jump even within the original lifetime,
        // and use the monotonic deadline if the wall clock stalls.
        const now = Date.now();
        if (now < this.lastWallTime) return false;
        this.lastWallTime = now;
        return !this.signal.aborted && !this.endpoint.signal?.aborted &&
            now < this.deadline && performance.now() < this.monotonicDeadline && this.endpoint.current() === true;
    }

    protected guard() {
        check(this.sessionCurrent(), 'expired');
    }

    protected async send(operation: Operation, id: string, body?: string[], checkGrant?: () => void) {
        return this.sendFrame([protocol, operation, id], body && encodeBody(body), checkGrant);
    }

    protected async sendFrame(fields: string[], bytes?: ArrayBuffer, checkGrant?: () => void | Promise<void>) {
        const authorize = async () => {
            this.guard();
            const verification = checkGrant?.();
            if (verification) {
                await verification;
                this.guard();
            }
        };
        try {
            await this.session!.send(fields, bytes, authorize, this.signal);
        } finally {
            if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
        }
    }

    protected finish(result: T) {
        this.guard();
        this.stop();
        this.resolve(result);
    }

    // Do not pass transport, decoder or provider errors (possibly sensitive) to callers.
    protected readonly fail = () => {
        if (this.signal.aborted) return;
        this.stop();
        this.reject(Error('Connect fill unavailable'));
    };

    private stop() {
        clearTimeout(this.timer);
        this.endpoint.signal?.removeEventListener('abort', this.fail);
        this.lifetime.abort();
        void this.session?.close().catch(() => {});
    }
}
