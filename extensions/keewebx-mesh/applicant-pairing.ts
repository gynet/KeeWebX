import { check, isDigest, type Identity } from '@keewebx/crypto';
import { pair, type PairEvents, type PairMembership } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { applicantVersion, type parseDeviceInvitation } from './member-invitation';

// The joining browser can display a code without issuing a network invitation.
// A distinct signed transcript prevents a Join QR from changing meaning when
// copied to a different pairing flow. Only the scanning owner supplies a network.
export async function pairApplicant(transport: PairTransport, me: Identity, network: Network,
    membership: PairMembership | undefined, scanned: ReturnType<typeof parseDeviceInvitation> | undefined,
    events: Omit<PairEvents, 'role' | 'membership' | 'joinContext'>, visible: () => boolean) {
    check(membership, 'membership required');
    const owner = scanned !== undefined;
    check(owner ? scanned.version === applicantVersion && isDigest(membership.networkId) &&
        membership.ownerKey === me.publicKey : membership.networkId === undefined &&
        membership.ownerKey === undefined, 'invalid applicant pairing');
    let networkId = membership.networkId;
    let comparing = false;
    let answer!: (approved: boolean) => void;
    const approval = new Promise<boolean>(resolve => { answer = resolve; });
    const job = await pair(transport, me, applicantVersion, network,
        scanned?.version === applicantVersion ? scanned.invitation : undefined, {
            ...events,
            joinContext: networkId ?? (id => { networkId = id; }),
            invite(text) { events.invite(JSON.stringify([applicantVersion, text])); },
            compare(code) {
                comparing = true;
                events.compare(code);
            },
            async beforeJoin(key, kind) {
                // The applicant's acknowledgement alone can never admit a device.
                return owner && !kind && await approval && !!events.beforeJoin && events.beforeJoin(key);
            },
            async paired(peer, kind, name) {
                check(!kind && comparing && isDigest(networkId) && visible(), 'inactive pairing');
                await events.paired({ ...peer, networkId, ownerKey: owner ? me.publicKey : peer.key, roster: true },
                    undefined, name);
            },
            failed(reason) {
                answer(false);
                events.failed(reason);
            }
        });
    if (!owner) return job;
    return {
        stop() { answer(false); job.stop(); },
        async accept() { if (comparing && visible()) answer(true); }
    };
}
