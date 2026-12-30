import { check, encode, hash, type Identity } from '@keewebx/crypto';
import {
    approveEnrollment, beginEnrollment, offerMembership, requestMembership, vaultMembership, type VerifiedMembership
} from '@keewebx/mesh';
import { route, runExchange, type Network, type PairTransport } from '@keewebx/p2p';

interface Consent {
    readonly networkId: string;
    readonly rosterSignature: string;
    readonly vaultId: string;
    readonly ownerKey: string;
    readonly memberKey: string;
    readonly nodeKey: string;
    readonly origin: string;
    readonly secret: string;
    readonly identity: Identity;
    readonly transport: PairTransport;
    readonly network: Network;
    readonly signal: AbortSignal;
    current(): void;
    verify(): Promise<void>;
}

/** A transient, explicitly approved permission. The signed scope is distinct
 * from the real vault ID, so these proofs can never enroll a sync recipient.
 * A fresh challenge pins this live session even when repeating the same choice.
 */
export async function enrollConnect(input: Consent) {
    const { networkId, rosterSignature, vaultId, ownerKey, memberKey, nodeKey, origin,
        identity, secret, transport, network, signal, current, verify } = input;
    current();
    const site = new URL(origin);
    check(site.protocol === 'https:' && site.origin === origin && origin.length <= 512 &&
        !site.hostname.endsWith('.'), 'Connect site required');
    const issuing = identity.publicKey === ownerKey;
    check(issuing || identity.publicKey === memberKey, 'Connect identity changed');
    const scope = await hash(encode('kwx/connect-permission/1', networkId, rosterSignature,
        vaultId, ownerKey, memberKey, nodeKey, origin).buffer);
    const room = await route(await hash(encode('kwx/connect-enroll/1', scope, secret).buffer), network, 'enroll');
    const permission = vaultMembership(scope, ownerKey, null);
    const peer = issuing ? memberKey : ownerKey;
    const options = { name: 'Connect permission', transport, room, identity, scope, peer, signal,
        check: current, beforeDispatch: verify };
    let accepted: VerifiedMembership | undefined;
    if (issuing) {
        await runExchange(options, endpoint => offerMembership(endpoint, async (request, proof) => {
            await verify();
            const signed = await permission.issue(identity, [
                { deviceId: memberKey, proof, capabilities: ['read', 'forward'] }
            ]);
            const reply = await approveEnrollment(identity, signed, memberKey, request, endpoint.check);
            accepted = signed;
            return reply;
        }));
    } else {
        const { proof } = await permission.prove(identity);
        const challenge = beginEnrollment(scope, ownerKey, memberKey, current);
        await runExchange(options, endpoint => requestMembership(endpoint, challenge.request, proof, async reply => {
            const signed = await challenge.accept(reply);
            const { members, epoch } = signed.list;
            check(epoch === 1 && members.length === 1 && members[0].deviceId === memberKey &&
                members[0].capabilities.length === 2, 'Unexpected Connect grant');
            signed.guard(memberKey)('read');
            signed.guard(memberKey)('forward');
            accepted = signed;
            return signed.checkpoint;
        }));
    }
    await verify();
    current();
    check(accepted && !signal.aborted, 'Connect consent interrupted');
    return accepted;
}
