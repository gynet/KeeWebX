import { check, isDigest, type Identity } from '@keewebx/crypto';
import { pair, parseInvitation, type PairEvents, type PairMembership } from '@keewebx/p2p/pairing';
import { normalizeDeviceName } from '@keewebx/p2p/session';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { requestLifetime, validateJoinRequest, type JoinRequest } from './join-request';
import { applicantVersion, memberApplicantVersion, pairReverse } from './applicant-pairing';

export { applicantVersion, memberApplicantVersion };
const version = 'kwxm1';
export const maxDeviceInvitationBytes = 512;

function checkNetwork(networkId: unknown, ownerKey: unknown) {
    check(isDigest(networkId) && typeof ownerKey === 'string' && /^04[0-9a-f]{128}$/.test(ownerKey),
        'invalid member invitation');
    return { networkId, ownerKey };
}

export function parseDeviceInvitation(text: string) {
    check(text.length <= maxDeviceInvitationBytes, 'invitation');
    const fields = JSON.parse(text);
    if (Array.isArray(fields) && (fields[0] === applicantVersion || fields[0] === memberApplicantVersion)) {
        const [, invitation] = fields;
        check(fields.length === 2 && typeof invitation === 'string', 'invitation');
        const inner = parseInvitation(invitation);
        check(inner.version === 'kwx2', 'invitation');
        const scope = fields[0] === applicantVersion ? applicantVersion : memberApplicantVersion;
        return { version: scope, role: 'applicant', expiry: inner.expiry, invitation } as const;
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
    showRequest?: boolean;
    visible(): boolean;
    beforeJoin(): Promise<boolean>;
};

// This flow can stage a request only. No membership, device store or
// replacement callback is passed to the temporary handshake.
export function pairForRequest(transport: PairTransport, me: Identity, network: Network,
    host: MemberInvitationHost, scanned: ReturnType<typeof parseDeviceInvitation> | undefined, events: RequestEvents) {
    const { membership, memberInvite, saveRequest } = host;
    check(membership && saveRequest, 'member requests unavailable');
    const local = me.publicKey;
    const name = normalizeDeviceName(host.name);
    let target: Required<PairMembership> | undefined;
    let expiry = scanned?.expiry;
    const common: PairEvents = {
        deviceName: name, current: events.current, compare: events.compare,
        progress: events.progress, negotiating: events.negotiating, retrying: events.retrying,
        invite(text) {
            const inner = parseInvitation(text);
            check(inner.version === 'kwx2', 'invalid member invitation');
            expiry = inner.expiry;
            if (events.showRequest) return events.invite(JSON.stringify([memberApplicantVersion, text]));
            check(memberInvite && target, 'invalid inviter');
            events.invite(JSON.stringify([version, target.networkId, target.ownerKey, expiry, text]));
        },
        async beforeJoin(key, kind) {
            return !kind && key !== target?.ownerKey && await events.beforeJoin();
        },
        async paired(peer, kind, proposed) {
            const deadline = expiry;
            const current = () => !!deadline && Date.now() < deadline && local === me.publicKey && events.visible();
            check(target && deadline && current() && !kind && proposed && peer.key !== local &&
                !peer.networkId && !peer.ownerKey && !peer.roster, 'invalid member request');
            const request = {
                ...target, inviterKey: memberInvite ? local : peer.key,
                applicantKey: memberInvite ? peer.key : local, applicantName: memberInvite ? proposed : name,
                secret: peer.secret, expiresAt: deadline + requestLifetime
            };
            validateJoinRequest(request);
            await saveRequest(request, current);
        },
        complete: events.complete, failed: events.failed
    };
    if (memberInvite) {
        check(!events.showRequest && (!scanned || scanned.version === memberApplicantVersion), 'members cannot join');
        target = checkNetwork(membership.networkId, membership.ownerKey);
    } else {
        check(membership.networkId === undefined && membership.ownerKey === undefined &&
            (events.showRequest ? !scanned : scanned?.version === version), 'detached browser required');
        if (scanned?.version === version) target = checkNetwork(scanned.networkId, scanned.ownerKey);
    }
    check(local !== target?.ownerKey, 'member invitation excludes owner');
    if (events.showRequest || scanned?.version === memberApplicantVersion) {
        // A detached issuer learns the destination only after comparison, over
        // the authenticated channel. This scope can only stage a JoinRequest.
        return pairReverse(transport, me, memberApplicantVersion, network,
            scanned?.version === memberApplicantVersion ? scanned.invitation : undefined, {
                ...common, requestTarget: target ?? (destination => { target = destination; })
            }, events.visible);
    }
    check(target, 'missing request destination');
    const scope = JSON.stringify([version, target.networkId, target.ownerKey]);
    return pair(transport, me, scope, network, scanned?.version === version ? scanned.invitation : undefined,
        { ...common, role: 'browser' });
}
