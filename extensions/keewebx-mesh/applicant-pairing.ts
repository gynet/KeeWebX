import { check, isDigest, type Identity } from '@keewebx/crypto';
import { pair, type PairEvents, type PairMembership } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import type { parseDeviceInvitation } from './member-invitation';

export const applicantVersion = 'kwxj1';
export const memberApplicantVersion = 'kwxjm1';

// The applicant displays the QR, so pair() waits for the applicant's confirmation.
// The scanner must also explicitly confirm the comparison before sending join.
export async function pairReverse(transport: PairTransport, me: Identity,
    scope: typeof applicantVersion | typeof memberApplicantVersion, network: Network, invitation: string | undefined,
    events: Omit<PairEvents, 'role' | 'membership'>, visible: () => boolean) {
    let comparing = false;
    let answer!: (approved: boolean) => void;
    const approval = new Promise<boolean>(resolve => { answer = resolve; });
    const job = await pair(transport, me, scope, network, invitation, {
        ...events,
        compare(code) {
            comparing = true;
            events.compare(code);
        },
        async beforeJoin(key, kind) {
            return !!invitation && !kind && await approval && !!events.beforeJoin && events.beforeJoin(key);
        },
        async paired(peer, kind, name) {
            check(!kind && comparing && visible(), 'inactive pairing');
            await events.paired(peer, undefined, name);
        },
        failed(reason) {
            answer(false);
            events.failed(reason);
        }
    });
    if (!invitation) return job;
    return {
        stop() { answer(false); job.stop(); },
        async accept() { if (comparing && visible()) answer(true); }
    };
}

// Only the scanning owner supplies a network in this scope.
export async function pairApplicant(transport: PairTransport, me: Identity, network: Network,
    membership: PairMembership | undefined, scanned: ReturnType<typeof parseDeviceInvitation> | undefined,
    events: Omit<PairEvents, 'role' | 'membership' | 'joinContext' | 'requestTarget'>, visible: () => boolean) {
    check(membership, 'membership required');
    const owner = scanned !== undefined;
    check(owner ? scanned.version === applicantVersion && isDigest(membership.networkId) &&
        membership.ownerKey === me.publicKey : membership.networkId === undefined &&
        membership.ownerKey === undefined, 'invalid applicant pairing');
    let networkId = membership.networkId;
    return pairReverse(transport, me, applicantVersion, network,
        scanned?.version === applicantVersion ? scanned.invitation : undefined, {
            ...events,
            joinContext: networkId ?? (id => { networkId = id; }),
            invite(text) { events.invite(JSON.stringify([applicantVersion, text])); },
            async paired(peer, kind, name) {
                check(isDigest(networkId), 'missing network');
                await events.paired({ ...peer, networkId, ownerKey: owner ? me.publicKey : peer.key, roster: true },
                    kind, name);
            }
        }, visible);
}
