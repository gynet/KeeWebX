import { check, identity } from '@keewebx/crypto';
import { verifyFillGrant, validUntil, type FillGrant } from './delegation';
import { makeRequest } from './live-box';
import type { ClientNetwork, ConnectProfile } from './profile';
import { forwardRequest, queryRoute } from './query-channel';

/** The trusted companion supplies the origin from the active browser handoff. */
export async function requestMemberFill(options: ClientNetwork, profile: ConnectProfile, input: FillGrant,
    origin: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const { networkId, ownerKey, admission, clientKey, origin: site } = profile.link;
    const grant = await verifyFillGrant(input, { networkId, ownerKey });
    const client = await identity(profile.keys);
    check(site === origin && client.publicKey === clientKey && clientKey === grant.clientKey &&
        admission === grant.admission, 'wrong Connect pairing');
    const pending = await makeRequest(grant, client, origin);
    signal.addEventListener('abort', pending.close, { once: true });
    try {
        signal.throwIfAborted();
        const live = validUntil(pending.request.expires);
        const reply = await forwardRequest({
            identity: client, peerKey: grant.nodeKey, transport: options.transport, signal,
            route: await queryRoute(options.network, grant), current: live
        }, 'query', pending.request);
        signal.throwIfAborted();
        const result = await pending.open(reply);
        signal.throwIfAborted();
        return result;
    } finally {
        signal.removeEventListener('abort', pending.close);
        pending.close();
    }
}
