import { check } from '@keewebx/crypto';
import { siteTag, validUntil, verifyFillGrant, type FillGrant } from './delegation';
import { verifyRequest, makeReply } from './live-box';
import { serveRequest } from './query-channel';
import type { MeshFillEndpoint } from './session';
import type { MeshFillApproval, MeshFillRequest } from './approval-types';

/** Shared across sessions in this Member's JS realm, independent of the forwarding node.
 * Keep only authenticated public identifiers and deadlines, never requests or responses.
 */
export class MemberReplayGuard {
    private readonly spent = new Map<string, number>();
    private retiredThrough = 0;

    consume(grant: FillGrant, now: number) {
        for (const [key, expiry] of this.spent) {
            if (expiry > now) continue;
            this.spent.delete(key);
            // A wall-clock rollback must not resurrect an evicted grant.
            this.retiredThrough = Math.max(this.retiredThrough, expiry);
        }
        const key = [grant.networkId, grant.ownerKey, grant.memberKey, grant.id].join(':');
        check(grant.issued <= now && now < grant.expires && grant.expires > this.retiredThrough &&
            !this.spent.has(key) && this.spent.size < 1024, 'Connect grant unavailable');
        this.spent.set(key, grant.expires);
    }
}

const attempts = new MemberReplayGuard();

export async function serveMemberFill(endpoint: MeshFillEndpoint, input: FillGrant, origin: string,
    approve: (request: MeshFillRequest, signal: AbortSignal) => Promise<MeshFillApproval | null>,
    trusted: Pick<FillGrant, 'networkId' | 'ownerKey' | 'vaultId' | 'rosterSignature'>) {
    const grant = await verifyFillGrant(input, trusted);
    check(grant.vaultId === trusted.vaultId && grant.rosterSignature === trusted.rosterSignature, 'stale grant');
    check(grant.memberKey === endpoint.identity.publicKey && grant.nodeKey === endpoint.peerKey &&
        grant.site === await siteTag(grant.id, origin), 'wrong member or site');
    const live = validUntil(grant.expires);
    let requestLive = () => true;
    let stillApproved = () => true;
    const current = () => live() && requestLive() && endpoint.current() === true &&
        trusted.networkId === grant.networkId && trusted.ownerKey === grant.ownerKey &&
        trusted.vaultId === grant.vaultId && trusted.rosterSignature === grant.rosterSignature &&
        endpoint.identity.publicKey === grant.memberKey && endpoint.peerKey === grant.nodeKey && stillApproved();
    await serveRequest({ ...endpoint, current }, 'approve', async (request, signal, revalidate) => {
        await verifyRequest(grant, request);
        requestLive = validUntil(request.expires);
        const deadline = AbortSignal.timeout(Math.max(0, Math.min(request.expires, grant.expires) - Date.now()));
        const active = AbortSignal.any([signal, deadline]);
        check(!active.aborted && current(), 'expired request');
        // Synchronously spend the whole grant after authenticating the request and before
        // prompting. Denial, cancellation and failed delivery never refund the attempt.
        attempts.consume(grant, Date.now());
        const response = await approve({ origin, id: request.id, peerKey: grant.clientKey }, active);
        // Headless may have lost its pairing or received a withdrawal while the user decided.
        // Perform the same round trip on decline so the node cannot infer the user's choice.
        await revalidate();
        if (response) stillApproved = () => response.current() === true;
        check(!active.aborted && current(), 'expired approval');
        return makeReply(grant, endpoint.identity, origin, request, response ? response.read() : null);
    });
}
