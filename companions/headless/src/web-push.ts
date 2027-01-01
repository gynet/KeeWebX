import { isDigest } from '@keewebx/crypto';
import { rosterClient, type DeviceRoster, type RosterPeer } from '@keewebx/mesh';
import { createWebPushSender, generateWebPushIdentity,
    type WebPushOptions, type WebPushResult, type WebPushSender } from '@keewebx/mesh/web-push';

interface Options {
    localKey: string;
    receiverKey: string;
    signal: AbortSignal;
    current(): void;
    fetch?: WebPushOptions['fetch'];
}

/** A process-local, explicitly configured receiver. Only the matching authenticated
 * channel may obtain the public key and return a subscription. No disk or vault access.
 */
export class HeadlessPush {
    private binding?: { roster: DeviceRoster; signal: AbortSignal };
    private closed = false;

    private constructor(private readonly options: Options, private readonly publicKey: string,
        private readonly sender: WebPushSender) {}

    static async create(options: Options) {
        const identity = await generateWebPushIdentity();
        const sender = createWebPushSender(identity, {
            fetch: options.fetch, signal: options.signal,
            current() { options.current(); return !options.signal.aborted; }
        });
        return new HeadlessPush({ ...options }, identity.vapidPublicKey, sender);
    }

    private close() {
        this.closed = true;
        this.binding = undefined;
        this.sender.revoke();
    }

    /** Reconcile only after the new signed roster and introductions are committed. */
    bind(roster: DeviceRoster, devices: readonly RosterPeer[], signal: AbortSignal) {
        if (this.closed || this.options.signal.aborted || signal.aborted) return;
        const { localKey, receiverKey } = this.options;
        try {
            const local = rosterClient(roster, localKey);
            const receiver = rosterClient(roster, receiverKey);
            const previous = this.binding?.roster;
            if (local.role !== 'headless' || receiver.role !== 'member' ||
                !devices.some(p => p.key === receiverKey && p.admission === receiver.admission &&
                    p.kind !== 'headless' && isDigest(p.secret)) ||
                (previous && (previous.networkId !== roster.networkId || previous.ownerKey !== roster.ownerKey ||
                    previous.version > roster.version ||
                    (previous.version === roster.version && previous.signature !== roster.signature) ||
                    rosterClient(previous, localKey).admission !== local.admission ||
                    rosterClient(previous, receiverKey).admission !== receiver.admission))) {
                if (previous) this.close();
                return;
            }
            this.binding = { roster, signal };
        } catch {
            if (this.binding) this.close();
        }
    }

    publicKeyFor(peerKey: string): string | null {
        if (this.closed || this.options.signal.aborted || !this.binding || this.binding.signal.aborted ||
            peerKey !== this.options.receiverKey) return null;
        try {
            this.options.current();
            return this.publicKey;
        } catch {
            this.close();
            return null;
        }
    }

    subscribe(peerKey: string, value: unknown): boolean {
        const key = this.publicKeyFor(peerKey);
        if (!key || !value || typeof value !== 'object' || Array.isArray(value) ||
            Object.keys(value).length !== 2 || !Object.hasOwn(value, 'vapidPublicKey') ||
            !Object.hasOwn(value, 'endpoint')) return false;
        const { vapidPublicKey, endpoint } = value as Record<string, unknown>;
        if (vapidPublicKey !== key) return false;
        if (endpoint === null) {
            this.close();
            return true;
        }
        if (typeof endpoint !== 'string') return false;
        try {
            this.sender.bind(endpoint);
            return true;
        } catch {
            return false;
        }
    }

    /** Caller has verified both the owner's grant and a fresh signed request. */
    async wake(peerKey: string, rosterSignature: string, requestId: string,
        signal: AbortSignal): Promise<WebPushResult> {
        const lease = this.binding;
        if (!lease || lease.roster.signature !== rosterSignature || !isDigest(requestId) ||
            signal.aborted || !this.publicKeyFor(peerKey)) return 'revoked';
        const result = await this.sender.wake(requestId, AbortSignal.any([lease.signal, signal]));
        if (result === 'gone') this.close();
        return result;
    }
}
