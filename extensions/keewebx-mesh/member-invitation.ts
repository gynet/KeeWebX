import { check, isDigest, type Identity } from '@keewebx/crypto';
import { pair, parseInvitation, type PairEvents, type PairMembership } from '@keewebx/p2p/pairing';
import { normalizeDeviceName } from '@keewebx/p2p/session';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { requestLifetime, validateJoinRequest, type JoinRequest } from './join-request';

const version = 'kwxm1';
export const applicantVersion = 'kwxj1';
export const maxDeviceInvitationBytes = 512;

function checkNetwork(networkId: unknown, ownerKey: unknown) {
    check(isDigest(networkId) && typeof ownerKey === 'string' && /^04[0-9a-f]{128}$/.test(ownerKey),
        'invalid member invitation');
    return { networkId, ownerKey };
}

export function parseDeviceInvitation(text: string) {
    check(text.length <= maxDeviceInvitationBytes, 'invitation');
    const fields = JSON.parse(text);
    if (Array.isArray(fields) && fields[0] === applicantVersion) {
        const [, invitation] = fields;
        check(fields.length === 2 && typeof invitation === 'string', 'invitation');
        const inner = parseInvitation(invitation);
        check(inner.version === 'kwx2', 'invitation');
        return { version: applicantVersion, role: 'applicant', expiry: inner.expiry, invitation } as const;
    }
    if (!Array.isArray(fields) || fields[0] !== version) return parseInvitation(text);
    const [, networkId, ownerKey, expiry, invitation] = fields;
    check(fields.length === 5 && typeof invitation === 'string', 'invalid member invitation');
    const inner = parseInvitation(invitation);
    check(inner.version === 'kwx2' && inner.expiry === expiry, 'invalid member invitation');
    return { version, role: 'browser', ...checkNetwork(networkId, ownerKey), expiry: inner.expiry, invitation } as const;
}

export interface MemberInvitationHost {
    name: string;
    membership?: PairMembership;
    memberInvite?: boolean;
    saveRequest?(request: JoinRequest, current: () => boolean): Promise<void>;
}

type RequestEvents = Pick<PairEvents, 'current' | 'invite' | 'compare' | 'progress' | 'negotiating' | 'retrying' |
    'complete' | 'failed'> & {
    visible(): boolean;
    beforeJoin(): Promise<boolean>;
};

// This flow can stage a request only. No membership, device store or
// replacement callback is passed to the temporary handshake.
export function pairForRequest(transport: PairTransport, me: Identity, network: Network,
    host: MemberInvitationHost, scanned: ReturnType<typeof parseDeviceInvitation> | undefined, events: RequestEvents) {
    const { membership, memberInvite, saveRequest } = host;
    check(membership && saveRequest, 'member requests unavailable');
    if (memberInvite) {
        check(!scanned, 'members cannot join');
    } else {
        check(scanned?.version === version && membership.networkId === undefined && membership.ownerKey === undefined,
            'detached browser required');
    }
    const target = scanned?.version === version ? scanned : undefined;
    const source = target ?? membership;
    const { networkId, ownerKey } = checkNetwork(source.networkId, source.ownerKey);
    const local = me.publicKey;
    check(local !== ownerKey, 'member invitation excludes owner');
    const name = normalizeDeviceName(host.name);
    let expiry = target?.expiry;
    // pair() includes the inner expiry and issuer in its transcript. The
    // distinct scope also binds both parties to the exact network and owner.
    const scope = JSON.stringify([version, networkId, ownerKey]);
    return pair(transport, me, scope, network, target?.invitation, {
        role: 'browser', deviceName: name, current: events.current, compare: events.compare,
        progress: events.progress, negotiating: events.negotiating, retrying: events.retrying,
        invite(text) {
            const inner = parseInvitation(text);
            check(memberInvite && inner.version === 'kwx2', 'invalid member invitation');
            expiry = inner.expiry;
            events.invite(JSON.stringify([version, networkId, ownerKey, expiry, text]));
        },
        async beforeJoin(key, kind) {
            return !kind && key !== ownerKey && await events.beforeJoin();
        },
        async paired(peer, kind, proposed) {
            const deadline = expiry;
            const current = () => !!deadline && Date.now() < deadline && local === me.publicKey && events.visible();
            check(deadline && current() && !kind && proposed && peer.key !== ownerKey && peer.key !== local &&
                !peer.networkId && !peer.ownerKey && !peer.roster, 'invalid member request');
            const request = {
                networkId, ownerKey, inviterKey: memberInvite ? local : peer.key,
                applicantKey: memberInvite ? peer.key : local, applicantName: memberInvite ? proposed : name,
                secret: peer.secret, expiresAt: deadline + requestLifetime
            };
            validateJoinRequest(request);
            await saveRequest(request, current);
        },
        complete: events.complete, failed: events.failed
    });
}
