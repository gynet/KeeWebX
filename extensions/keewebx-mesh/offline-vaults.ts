import { check, hash, type Identity } from '@keewebx/crypto';
import { catalogTransferTimeoutMs, type OfflineEvents, type OfflineSend } from '@keewebx/sync/catalog';
import { decodeOffline, encodeOffline, signOfflineGrant, verifyOfflineGrant, type OfflineGrant } from '@keewebx/sync/offline';
import { isRosterMember } from './device-groups';
import { MemberChannel } from './member-channel';
import { offlinePermissions, type Device } from './store';

export interface OfflineOffer {
    owner: Device;
    node: Device;
    grant: OfflineGrant;
}

interface Snapshot {
    fileId: string;
    head: string;
    name: string;
}
interface Request {
    offer: OfflineOffer;
    resolve(bytes: ArrayBuffer): void;
    reject(): void;
}
export type MemberReceipt = { head: string; status: 'sending' | 'stored' | 'failed' };

export interface MemberLink {
    node: Device;
    me: Identity;
    active(): boolean;
    channel: MemberChannel;
    receipts: Map<string, MemberReceipt>;
}
interface Link extends MemberLink {
    send: OfflineSend;
    requests: Map<string, Request>;
    backups: Map<string, Snapshot>;
    shared: Set<string>;
    listed: OfflineGrant[];
    hasList?: boolean;
    visible: OfflineOffer[];
    writing: Promise<void>;
    sentRoster?: string;
    revision: number;
}

type Access = Awaited<ReturnType<typeof offlinePermissions>>;

function browser(state: Access, key: string) {
    return state.members.find(peer => peer.key === key && peer.kind !== 'headless');
}

function resolve(state: Access, link: Link, grant: OfflineGrant): OfflineOffer | undefined {
    if (!state.roster || grant.roster !== state.roster.signature || grant.networkId !== state.roster.networkId ||
        grant.recipient !== link.me.publicKey || grant.node !== link.node.key) return;
    const owner = browser(state, grant.owner);
    if (owner) return { node: state.node, owner, grant };
}

// The node is only the transport. The original browser authorizes exactly one
// recipient, content hash and membership snapshot. A new link never inherits
// the previous connection's picker entries or outstanding download.
export class OfflineVaults {
    private readonly links = new Map<string, Link>();
    // Directory refreshes reuse the verified grants. A new list, even with
    // identical signatures, supplies fresh evidence from the current node.
    private readonly unavailable = new WeakSet<OfflineGrant>();

    constructor(private readonly notify: () => void, private readonly permissions = offlinePermissions) {}

    offers(): readonly OfflineOffer[] {
        return [...this.links.values()].flatMap(link => link.active() ? link.visible : []);
    }

    backups(): readonly OfflineOffer[] {
        return this.offers().filter(({ grant }) => !this.unavailable.has(grant));
    }

    memberStatus(node: string, id: string, head: string) {
        const link = this.links.get(node);
        if (!link?.channel.ready) return;
        const receipt = link.receipts.get(id);
        if (receipt?.head === head) return receipt.status;
    }

    *memberLinks(fileId: string, receivedId?: string) {
        for (const link of this.links.values()) {
            if (!link.active()) continue;
            const offer = receivedId ? link.visible.find(item => item.grant.id === receivedId) : undefined;
            const source = !receivedId ? [...link.shared].find(id => link.backups.get(id)?.fileId === fileId) : undefined;
            if (!offer && !source) continue;
            if (link.channel.ready) yield { link: link as MemberLink, offer, source };
        }
    }

    listed(link: MemberLink, offer: OfflineOffer) {
        return link.active() && !!this.links.get(link.node.key)?.visible.some(item =>
            item.grant.signature === offer.grant.signature && item.owner.secret === offer.owner.secret);
    }

    // A node can receive a new roster before the introduction to a late
    // member. Its first catalog may omit a grant it could not accept yet.
    missing(owner: Device, id: string, members: ReadonlyMap<string, { admission?: string }>) {
        for (const link of this.links.values()) {
            const { node } = link;
            const member = members.get(node.key);
            if (!member || member.admission !== node.admission || node.networkId !== owner.networkId ||
                !link.active() || !link.hasList) continue;
            if (!link.visible.some(offer => offer.grant.id === id && offer.owner.key === owner.key)) return true;
        }
        return false;
    }

    // A request can only repeat a local, already stored snapshot. reconcile()
    // reloads the current authorization instead of trusting the requester.
    recheck(fileId: string) {
        for (const link of this.links.values()) {
            for (const [id, snapshot] of link.backups) {
                if (link.active() && snapshot.fileId === fileId) this.reconcile(link, false, id);
            }
        }
    }

    private async refresh(link: Link) {
        const revision = ++link.revision;
        let visible: OfflineOffer[] = [];
        if (link.listed.length) {
            const state = await this.permissions(link.node, false).catch(() => undefined);
            if (state) for (const grant of link.listed) {
                const offer = resolve(state, link, grant);
                if (offer) visible.push(offer);
            }
        }
        if (!link.active() || revision !== link.revision) return;
        for (const { grant } of link.visible) {
            if (!visible.some(item => item.grant.signature === grant.signature)) link.receipts.delete(grant.id);
        }
        link.visible = visible;
        for (const { offer, reject } of link.requests.values()) {
            if (!visible.some(item => item.grant.signature === offer.grant.signature)) reject();
        }
        this.notify();
    }

    // A full intersection on reconnect propagates withdrawals committed
    // while the node was away, including for vaults that are now locked.
    private reconcile(link: Link, retain: boolean, only?: string) {
        const dispatched = link.sentRoster;
        link.writing = link.writing.then(async () => {
            if (!link.active()) return;
            const state = await this.permissions(link.node, true);
            if (!link.active()) return;
            const { roster, shares } = state;
            if (retain) {
                const keep = shares.map(({ sourceId, recipients }) => ({
                    sourceId, ids: recipients.map(recipient => recipient.id)
                }));
                await link.send(['retain'], encodeOffline(keep));
            }
            // A directory change can wake us before the new roster has left
            // this browser. Withdrawals still take effect immediately.
            const inOrder = () => dispatched === link.sentRoster && (!dispatched || dispatched === roster?.signature);
            for (const [sourceId, snapshot] of link.backups) {
                if (only && only !== sourceId) continue;
                const share = shares.find(item => item.sourceId === sourceId && item.fileId === snapshot.fileId);
                if (!share) {
                    link.shared.delete(sourceId);
                    if (link.backups.get(sourceId) === snapshot) link.backups.delete(sourceId);
                    continue;
                }
                if (!roster || !inOrder()) continue;
                const edits = link.channel.ready;
                const grants = await Promise.all(share.recipients.map(({ key, id }) =>
                    signOfflineGrant(link.me, { networkId: roster.networkId, roster: roster.signature,
                        node: link.node.key, recipient: key, sourceId, id, head: snapshot.head, name: snapshot.name }, edits)));
                if (!link.active() || !inOrder()) return;
                if (link.backups.get(sourceId) !== snapshot) continue;
                await link.send([edits ? 'member-access' : 'access', sourceId], encodeOffline(grants));
                if (grants.length) link.shared.add(sourceId);
                else link.shared.delete(sourceId);
            }
        }).catch(() => {
            // A failed read cannot justify keeping any previous permission.
            if (link.active()) return link.send(['retain'], encodeOffline([])).catch(() => {});
        });
    }

    changed() {
        for (const link of this.links.values()) {
            void this.refresh(link);
            this.reconcile(link, true);
        }
    }

    session(node: Device, me: Identity, current: () => boolean) {
        if (!isRosterMember(node) || node.kind !== 'headless') return;
        let link: Link | undefined;
        const events: OfflineEvents = {
            ready: send => {
                if (!current()) return;
                const active = (): boolean => current() && this.links.get(node.key) === self;
                const self: Link = {
                    node, me, send, active, receipts: new Map(), shared: new Set(),
                    channel: new MemberChannel(send, active, () => {
                        if (active() && self.channel.ready && self.backups.size) this.reconcile(self, false);
                        if (active()) this.notify();
                    }),
                    requests: new Map(), backups: new Map(), visible: [], listed: [], revision: 0, writing: Promise.resolve()
                };
                link = self;
                const previous = this.links.get(node.key);
                this.links.set(node.key, self);
                previous?.channel.close();
                if (previous?.visible.length) this.notify();
                // Negotiate before the first backup can complete. The owner
                // may close the app immediately after seeing its receipt.
                queueMicrotask(() => self.channel.start());
                this.reconcile(self, true);
            },
            message: async (fields, bytes) => {
                if (!link?.active()) return;
                const [kind, id, head] = fields;
                if (kind.startsWith('member-')) return link.channel.receive(fields, bytes);
                if (kind === 'list' && fields.length === 1) {
                    const values = decodeOffline(bytes);
                    check(Array.isArray(values) && values.length <= 128, 'offline offers');
                    const grants = await Promise.all(values.map(verifyOfflineGrant));
                    check(new Set(grants.map(g => g.id)).size === grants.length, 'duplicate offline offer');
                    link.hasList = true;
                    link.listed = grants;
                    return this.refresh(link);
                }
                const request = link.requests.get(id);
                if (!request) return;
                const matches = kind === 'data' && fields.length === 3 && head === request.offer.grant.head &&
                    bytes && await hash(bytes) === head;
                const state = matches ? await this.permissions(node, false).catch(() => undefined) : undefined;
                if (!link.active() || link.requests.get(id) !== request) return request.reject();
                const listed = link.visible.find(item => item.grant.signature === request.offer.grant.signature);
                if (!listed) return request.reject();
                const offer = state && resolve(state, link, request.offer.grant);
                if (!bytes || !offer || offer.owner.secret !== request.offer.owner.secret) {
                    request.reject();
                    if (!this.unavailable.has(listed.grant)) {
                        this.unavailable.add(listed.grant);
                        this.notify();
                    }
                    return;
                }
                request.resolve(bytes);
                if (this.unavailable.delete(listed.grant)) this.notify();
            },
            closed: () => {
                if (!link) return;
                link.channel.close();
                for (const request of link.requests.values()) request.reject();
                if (this.links.get(node.key) === link) {
                    this.links.delete(node.key);
                    this.notify();
                }
            }
        };
        return {
            events,
            rosterSent: (signature: string) => {
                if (!link?.active() || link.sentRoster === signature) return;
                link.sentRoster = signature;
                // Headless retires grants from the previous snapshot. Reissue
                // only existing shares, in order on this same catalog link.
                if (link.listed.length) void this.refresh(link);
                if (link.backups.size) this.reconcile(link, false);
            },
            backedUp: (sourceId: string, snapshot: Snapshot) => {
                if (!link?.active()) return;
                link.backups.set(sourceId, snapshot);
                this.reconcile(link, false, sourceId);
                return link.writing;
            }
        };
    }

    async download(offer: OfflineOffer, signal: AbortSignal): Promise<ArrayBuffer> {
        const link = this.links.get(offer.node.key);
        const { id, head, signature } = offer.grant;
        check(link && link.active() && !signal.aborted && !link.requests.size &&
            link.visible.some(entry => entry.grant.signature === signature), 'offline offer unavailable');
        return new Promise<ArrayBuffer>((resolve, reject) => {
            const done = (bytes?: ArrayBuffer) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
                if (link.requests.get(id) === request) link.requests.delete(id);
                if (bytes) resolve(bytes);
                else reject(Error('offline offer unavailable'));
            };
            const cancel = () => done();
            const request = { offer, resolve: done, reject: cancel };
            const timer = setTimeout(cancel, catalogTransferTimeoutMs);
            link.requests.set(id, request);
            signal.addEventListener('abort', cancel, { once: true });
            void link.send(['get', id, head], undefined, signal).catch(cancel);
        });
    }
}
