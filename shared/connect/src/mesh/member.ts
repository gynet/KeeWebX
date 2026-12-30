import { check } from '@keewebx/crypto';
import { siteTag, validUntil, verifyFillGrant, type FillGrant } from './delegation';
import { verifyRequest, makeReply } from './live-box';
import { serveRequest } from './query-channel';
import type { MeshFillEndpoint } from './session';
import type { MeshFillApproval, MeshFillRequest } from './approval-types';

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
    const current = () => live() && requestLive() && endpoint.current() === true && stillApproved();
    await serveRequest({ ...endpoint, current }, 'approve', async (request, signal) => {
        await verifyRequest(grant, request);
        requestLive = validUntil(request.expires);
        const deadline = AbortSignal.timeout(Math.max(0, Math.min(request.expires, grant.expires) - Date.now()));
        const active = AbortSignal.any([signal, deadline]);
        check(!active.aborted && current(), 'expired request');
        const response = await approve({ origin, id: request.id, peerKey: grant.clientKey }, active);
        if (response) stillApproved = () => response.current() === true;
        check(!active.aborted && current(), 'expired approval');
        return makeReply(grant, endpoint.identity, origin, request, response ? response.read() : null);
    });
}
