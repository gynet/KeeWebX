import { check, hash, type Identity } from '@keewebx/crypto';
import { catalogTransferTimeoutMs, type OfflineEvents, type OfflineSend } from '@keewebx/sync/catalog';
import { decodeOffline, encodeOffline, signOfflineGrant, verifyOfflineGrant, type OfflineGrant } from '@keewebx/sync/offline';
import { isRosterMember } from './device-groups';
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
interface Link {
    node: Device;
    me: Identity;
    send: OfflineSend;
    active(): boolean;
    requests: Map<string, Request>;
    backups: Map<string, Snapshot>;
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
                    if (link.backups.get(sourceId) === snapshot) link.backups.delete(sourceId);
                    continue;
                }
                if (!roster || !inOrder()) continue;
                const grants = await Promise.all(share.recipients.map(({ key, id }) =>
                    signOfflineGrant(link.me, { networkId: roster.networkId, roster: roster.signature,
                        node: link.node.key, recipient: key, sourceId, id, head: snapshot.head, name: snapshot.name })));
                if (!link.active() || !inOrder()) return;
                if (link.backups.get(sourceId) === snapshot) await link.send(['access', sourceId], encodeOffline(grants));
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
                const self: Link = {
                    node, me, send, active: () => current() && this.links.get(node.key) === self,
                    requests: new Map(), backups: new Map(), visible: [], listed: [], revision: 0, writing: Promise.resolve()
                };
                link = self;
                const previous = this.links.get(node.key);
                this.links.set(node.key, self);
                if (previous?.visible.length) this.notify();
                this.reconcile(self, true);
            },
            message: async (fields, bytes) => {
                if (!link?.active()) return;
                const [kind, id, head] = fields;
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
