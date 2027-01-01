import { check, type Identity } from '@keewebx/crypto';
import type { Pair, PairDeclaration, PairReview } from '@keewebx/p2p/pairing';
import type { BrowserPairAction } from 'app/extension-host/sync-contribution';
import { requestLifetime, validateJoinRequest } from './join-request';
import type { MemberInvitationHost } from './member-invitation';
import type { pairingRecord } from './pairing-record';
import type { Device } from './store';

interface Host extends MemberInvitationHost {
    verify?(): Promise<void>;
    installed(device: Device, replaced: boolean): void;
}

// A signed declaration can narrow access. It cannot choose which local
// identity signs, bypass vault sharing, or install a device in another role.
export class TemporaryAdmission {
    readonly declaration: PairDeclaration;
    private deliver?: () => void;
    private saved = false;

    constructor(private host: Host, private me: Identity, private record: ReturnType<typeof pairingRecord>,
        private current: () => boolean, private browser?: BrowserPairAction) {
        const { networkId, ownerKey } = host.membership ?? {};
        const name = host.name;
        if (!networkId) {
            check(!ownerKey && !host.memberInvite, 'invalid detached state');
            this.declaration = { role: 'applicant', name };
        } else {
            check(ownerKey && (me.publicKey === ownerKey) === !host.memberInvite, 'role changed');
            this.declaration = { role: host.memberInvite ? 'member' : 'owner', networkId, ownerKey, name };
        }
    }

    get connectOrigin() {
        if (this.declaration.role === 'owner' && !this.browser?.disabled) {
            return this.browser?.acceptsSite ?? this.browser?.origin;
        }
    }

    get committed() { return this.saved; }
    get notifyBrowser() { return this.deliver; }

    private provider(review: PairReview) {
        const allowed = this.connectOrigin;
        check(this.browser && review.origin && review.remote.role === 'connect' &&
            review.origin === review.remote.origin && review.ownerKey === this.me.publicKey &&
            (typeof allowed === 'function' ? allowed(review.origin) === true : allowed === review.origin),
            'autofill unavailable');
        return this.browser;
    }

    async approve(review: PairReview) {
        if (!this.current()) return false;
        await this.host.verify?.();
        if (!this.current()) return false;
        switch (review.kind) {
            case 'connect':
                await this.provider(review).verify(review.networkId, review.ownerKey, review.key);
                return this.current();
            case 'request': return !!this.host.saveRequest;
            case 'backup': return this.record.beforeJoin(review.key, 'headless', true);
            case 'membership': return this.record.beforeJoin(review.key);
        }
    }

    async commit(peer: Pair, review: PairReview) {
        check(this.current() && !this.saved && peer.key === review.key, 'stale pairing');
        await this.host.verify?.();
        check(this.current(), 'stale pairing');
        const { key, ownerKey, networkId, remote } = review;
        switch (review.kind) {
            case 'connect':
                this.deliver = await this.provider(review).register(peer.secret, networkId, ownerKey, key, this.current, review.origin!);
                break;
            case 'request': {
                const inviter = this.declaration.role === 'member';
                const applicant = inviter ? remote : this.declaration;
                check(applicant.role === 'applicant' && this.host.saveRequest, 'invalid request');
                const request = {
                    networkId, ownerKey, inviterKey: inviter ? this.me.publicKey : key,
                    applicantKey: inviter ? key : this.me.publicKey, applicantName: applicant.name,
                    secret: peer.secret, expiresAt: review.expiry + requestLifetime
                };
                validateJoinRequest(request);
                await this.host.saveRequest(request, this.current);
                break;
            }
            case 'backup':
            case 'membership': {
                check(remote.role !== 'connect' && peer.roster, 'missing roster');
                const kind = review.kind === 'backup' ? 'headless' : undefined;
                const { device, replaced } = await this.record.save(peer, kind, remote.name);
                this.host.installed(device, replaced);
                break;
            }
        }
        this.saved = true;
    }
}
