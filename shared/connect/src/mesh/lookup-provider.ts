import { readOffer, readReply, readyId, type ReminderProvider } from './reminders';
export type { ReminderProvider, ReminderOffer, ReminderReply } from './reminders';
import { type Identity } from '@keewebx/crypto';
import { FillSession, type MeshFillEndpoint } from './session';
import { checkedLink, type ConnectLink } from './pair';
import type { ClientNetwork } from './profile';
import { ConnectQueryProvider, type QueryProviderAdapter } from './query-provider';
import { QueryError, requireQuery, type QueryRequest, type SelectRequest } from './query-contract';
import { header, lookupChannel, pack, unpack } from './lookup-channel';

export interface LookupProviderOptions extends ClientNetwork {
    readonly identity: Identity;
    /** The owner's original link or the authorized provider's scoped link. */
    readonly link: ConnectLink;
    readonly timeoutMs?: number;
    readonly reminders?: ReminderProvider;
    readonly adapter: QueryProviderAdapter & { verify(): Promise<void> };
}

class LookupProvider extends FillSession<void> {
    private readonly provider: ConnectQueryProvider;
    private offered = false;
    private next: 'query' | 'select' | 'processing' | 'ack' | 'closed' = 'query';
    private pending?: { id: string; sent: Promise<void>; next: 'select' | 'closed' };
    private confirmation?: Promise<void>;

    constructor(endpoint: MeshFillEndpoint, purpose: string, adapter: LookupProviderOptions['adapter'],
        private readonly reminders?: ReminderProvider) {
        super(endpoint, 'provider', purpose, true);
        this.provider = new ConnectQueryProvider({
            origin: adapter.origin, signal: AbortSignal.any([this.signal, adapter.signal]),
            // The approval can resume after sleep before the timeout callback runs.
            current: () => this.sessionCurrent() && adapter.current(), allowsMetadata: () => adapter.allowsMetadata(),
            verify: () => adapter.verify(), find: (request, signal) => adapter.find(request, signal),
            versions: adapter.versions?.bind(adapter)
        });
    }

    protected override guard() {
        // The same binding guards both transport operations and protected reads.
        requireQuery(this.provider.current());
    }

    protected async ready() {
        await this.sendFrame(header('ready', readyId(!!this.reminders)), undefined, () => this.provider.revalidate());
    }

    protected async message(fields: string[], bytes?: ArrayBuffer) {
        const { op, id, body, reminder } = unpack(fields, bytes);
        if (op === 'ack') {
            const pending = this.pending;
            requireQuery(this.next === 'ack' && pending && id === pending.id);
            this.next = 'processing';
            await pending.sent;
            this.pending = undefined;
            this.confirmation = this.sendFrame(header('done', id), undefined, () => this.provider.revalidate());
            await this.confirmation;
            this.next = pending.next;
            return;
        }
        requireQuery(body && (body.kind === 'query' || body.kind === 'select') && this.next === body.kind);
        this.next = 'processing';
        this.confirmation = undefined;
        // A disconnect or an out-of-order frame must cancel the prompt immediately.
        void this.respond(id, body, reminder).catch(this.fail);
    }

    private async respond(id: string, request: QueryRequest | SelectRequest, reminder?: unknown) {
        if (request.kind === 'select' && this.offered) {
            // Receipt suppresses fallback. It is never an approval or a result.
            await this.sendFrame(header('ack', id), undefined, () => this.provider.revalidate());
        }
        const response = await this.provider.handle(request);
        this.guard();
        let reply;
        if (reminder !== undefined) {
            requireQuery(this.reminders && request.kind === 'query' && response.kind === 'matches');
            this.offered = true;
            try {
                const offered = readOffer(reminder);
                requireQuery(offered.vapidPublicKey !== this.peerKey);
                const value = await this.reminders.receive(offered, this.signal);
                if (value && value.vapidPublicKey === offered.vapidPublicKey) reply = readReply(value);
            } catch { /* Invalid optional metadata never authorizes a subscription. */ }
        }
        const sent = this.sendFrame(header(response.kind, id), pack(response, reply), async () => {
            await this.provider.revalidate();
            this.next = 'ack';
        });
        this.pending = { id, sent, next: request.kind === 'query' ? 'select' : 'closed' };
        await sent;
    }

    protected override eof() {
        // The picker may close after a confirmed list without requesting a fill.
        requireQuery(this.confirmation);
        void this.confirmation.then(() => this.finish()).catch(this.fail);
    }
}

/** Serve one authenticated browser. Each lookup pins one site inside its signed scope. */
export async function serveLookup(options: LookupProviderOptions): Promise<void> {
    const { adapter } = options;
    try {
        adapter.signal.throwIfAborted();
        const { identity, network, transport, timeoutMs } = options;
        const link = checkedLink(options.link);
        const provider = identity.publicKey;
        const { purpose, route } = await lookupChannel(link, provider, network);
        await new LookupProvider({
            identity, peerKey: link.clientKey, transport, route, timeoutMs, signal: adapter.signal,
            current: () => identity.publicKey === provider && adapter.origin === link.origin
        }, purpose, adapter, options.reminders).run();
    } catch { throw new QueryError(adapter.signal.aborted ? 'cancelled' : 'unavailable'); }
}

export * from './query-provider';
