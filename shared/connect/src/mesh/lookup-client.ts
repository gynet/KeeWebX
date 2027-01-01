import { readOffer, readReply, supportsReminders, type ReminderClient } from './reminders';
export type { ReminderClient, ReminderOffer, ReminderReply } from './reminders';
import { identity } from '@keewebx/crypto';
import { FillSession, type MeshFillEndpoint } from './session';
import { providerLink } from './pair';
import type { ClientNetwork, ConnectProfile } from './profile';
import { ConnectQueryClient, type QueryClientAdapter } from './query';
import { permitsLookupOrigin, QueryError, requireQuery, type QueryRequest, type SelectRequest, type QueryMatches,
    type FillResult } from './query-contract';
import { header, lookupChannel, pack, unpack } from './lookup-channel';

export interface LookupClientOptions extends ClientNetwork,
    Pick<QueryClientAdapter, 'origin' | 'signal' | 'current' | 'deliver' | 'provider'> {
    readonly profile: ConnectProfile;
    readonly reminders?: ReminderClient;
    readonly timeoutMs?: number;
    responding?(): void;
}

type Use<T> = (client: ConnectQueryClient, signal: AbortSignal, path?: 'direct' | 'relay') => Promise<T>;
type Reply = QueryMatches | FillResult;

class LookupClient<T> extends FillSession<T> {
    private negotiated = false;
    private offered = false;
    private received = false;
    private next: 'ready' | 'query' | 'select' | 'closed' = 'ready';
    private pending?: { id: string; request: QueryRequest | SelectRequest; reply?: Reply;
        resolve(reply: Reply): void; reject(error: Error): void };

    constructor(endpoint: MeshFillEndpoint, purpose: string, private readonly host: LookupClientOptions,
        private readonly use: Use<T>) {
        super(endpoint, 'client', purpose, true);
        this.signal.addEventListener('abort', () => {
            this.pending?.reject(new QueryError('cancelled'));
            this.pending = undefined;
        }, { once: true });
    }

    protected async ready() {} // Wait for the provider's signed capability before invoking the picker.

    private async exchange(request: QueryRequest | SelectRequest) {
        this.guard();
        requireQuery(!this.pending && this.next === request.kind, 'stale');
        this.next = request.kind === 'query' ? 'select' : 'closed';
        let offer: import('./reminders').ReminderOffer | undefined;
        if (request.kind === 'query' && this.negotiated) {
            try {
                const offered = await this.host.reminders?.offer(this.peerKey);
                if (offered) offer = readOffer(offered);
            } catch { /* Storage errors do not block an ordinary lookup. */ }
            this.offered = !!offer;
            this.guard();
        }
        const id = request.kind === 'query' ? request.queryId : request.requestId;
        return new Promise<Reply>((resolve, reject) => {
            this.pending = { id, request, resolve, reject };
            void this.sendFrame(header(request.kind, id), pack(request, offer)).catch(this.fail);
        });
    }

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { op, id, body, protocol, reminder } = unpack(fields, bytes);
        if (this.next === 'ready') {
            requireQuery(op === 'ready');
            this.next = 'query';
            this.negotiated = !!this.host.reminders && supportsReminders(id);
            const { host } = this;
            const client = new ConnectQueryClient({
                origin: host.origin, provider: host.provider, protocols: [protocol], signal: this.signal,
                current: () => { this.guard(); return true; },
                allowsMetadata: () => !this.signal.aborted,
                exchange: request => this.exchange(request),
                deliver: (values, signal) => host.deliver(values, signal)
            });
            // The ordered channel must remain free to receive replies while the picker waits.
            void this.use(client, this.signal, this.connectionPath).then(result => {
                requireQuery(!this.pending);
                this.finish(result);
            }).catch(this.fail);
            return;
        }
        const pending = this.pending;
        requireQuery(pending && pending.id === id);
        if (pending.reply) {
            requireQuery(op === 'done');
            this.pending = undefined;
            pending.resolve(pending.reply);
            return;
        }
        const { request } = pending;
        if (op === 'ack') {
            requireQuery(this.offered && !this.received && request.kind === 'select');
            this.received = true;
            this.host.reminders?.received(this.peerKey);
            return;
        }
        if (reminder !== undefined) requireQuery(this.offered && request.kind === 'query');
        requireQuery(body && body.origin === request.origin && body.queryId === request.queryId &&
            (body.kind === 'matches' || body.kind === 'denied' || body.kind === 'result'));
        requireQuery((body.kind === 'matches') === (request.kind === 'query'));
        if (reminder !== undefined) {
            try { await this.host.reminders?.remember(this.peerKey, readReply(reminder)); }
            catch { /* Notification storage is optional. */ }
            this.guard();
        }
        pending.reply = body;
        await this.sendFrame(header('ack', id));
    }
}

/** One authenticated lookup, with an optional selection before the callback returns. */
export async function withLookupClient<T>(options: LookupClientOptions, use: Use<T>): Promise<T> {
    const { signal } = options;
    try {
        signal.throwIfAborted();
        const { profile, provider: { id }, network, transport, origin, timeoutMs } = options;
        const link = await providerLink(profile.link, id);
        requireQuery(permitsLookupOrigin(link.origin, origin));
        const client = await identity(profile.keys);
        const { purpose, route } = await lookupChannel(link, id, network);
        return await new LookupClient({ identity: client, peerKey: id, transport, route, signal, timeoutMs,
            responding: options.responding,
            current: () => client.publicKey === link.clientKey && options.provider.id === id &&
                options.origin === origin && options.current() === true
        }, purpose, options, use).run();
    } catch { throw new QueryError(signal.aborted ? 'cancelled' : 'unavailable'); }
}

export * from './query';
