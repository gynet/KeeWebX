import { check, encode, hash, isDigest, type Identity } from '@keewebx/crypto';
import {
    normalizeDeviceName, route, runExchange, validateNetwork,
    type ExchangeEndpoint, type ExchangeHandler, type Network, type PairTransport
} from '@keewebx/p2p';
import { validateJoinRequest, type JoinRequest } from './join-request';

interface Decision {
    approve: boolean;
    commit(): Promise<string>;
}

type Receive = (result?: { secret: string; name: string }) => Promise<void>;

interface JoinOptions {
    request: JoinRequest;
    identity: Identity;
    network: Network;
    transport: PairTransport;
    signal: AbortSignal;
    current(): boolean;
    name: string;
    owner?: Decision;
    receive?: Receive;
}

function checkLink(secret: string, request: JoinRequest) {
    check(isDigest(secret) && secret !== request.secret && secret !== request.networkId, 'invalid admission secret');
}

function ownerChannel(endpoint: ExchangeEndpoint, request: JoinRequest, decision: Decision, name: string): ExchangeHandler {
    let phase: 'join' | 'receipt' | 'done' = 'join';
    return {
        async message(fields, bytes) {
            check(!bytes && fields.length === 1 && fields[0] === phase && phase !== 'done', 'join request');
            if (phase === 'receipt') {
                phase = 'done';
                return endpoint.end();
            }
            // A decision alone cannot create a member. Wait for the pinned
            // applicant to prove its identity and request this exact admission.
            phase = 'receipt';
            if (!decision.approve) return endpoint.send(['declined']);
            const secret = await decision.commit();
            checkLink(secret, request);
            return endpoint.send(['approved', secret, name]);
        }
    };
}

function applicantChannel(endpoint: ExchangeEndpoint, request: JoinRequest, receive: Receive): ExchangeHandler {
    let received = false;
    return {
        ready: () => endpoint.send(['join']),
        async message(fields, bytes) {
            const [kind, secret, name] = fields;
            check(!bytes, 'join payload');
            if (received) {
                check(kind === 'end' && fields.length === 1, 'join end');
                return endpoint.finish();
            }
            if (kind === 'approved') {
                check(fields.length === 3, 'join approval');
                checkLink(secret, request);
                await receive({ secret, name: normalizeDeviceName(name) });
            } else {
                check(kind === 'declined' && fields.length === 1, 'join decision');
                await receive(undefined);
            }
            received = true;
            return endpoint.send(['receipt']);
        }
    };
}

/** Only the owner and the applicant take part in this exchange. The inviter
 * knows the temporary rendezvous secret, never the final device link. */
export async function runJoinChannel(options: JoinOptions): Promise<void> {
    const { identity, transport, signal, receive } = options;
    const request = { ...options.request };
    validateJoinRequest(request);
    const { networkId, ownerKey, inviterKey, applicantKey, applicantName, expiresAt, secret } = request;
    const { publicKey } = identity;
    const owner = options.owner && { ...options.owner };
    const name = normalizeDeviceName(options.name);
    check(owner ? publicKey === ownerKey && receive === undefined && typeof owner.approve === 'boolean' &&
        typeof owner.commit === 'function' : publicKey === applicantKey && typeof receive === 'function', 'join role');
    const current = () => {
        check(!signal.aborted && options.current(), 'join cancelled');
        check(Date.now() < expiresAt, 'join expired');
    };
    current();
    const { relays, stun, turn, requestRelay } = validateNetwork(options.network);
    const network = { relays: [...relays], stun: [...stun], turn, requestRelay };
    const scope = await hash(encode('kwx/member-join/1', networkId, ownerKey, inviterKey, applicantKey,
        applicantName, expiresAt, secret).buffer);
    const roomSecret = await hash(encode('member-join-room', scope).buffer);
    const room = await route(roomSecret, network, 'admit');
    await runExchange({
        name: 'member join', transport, signal, scope, room, peer: owner ? applicantKey : ownerKey,
        identity: { publicKey, sign: identity.sign.bind(identity) },
        check: current, async beforeDispatch() { current(); }
    }, endpoint => {
        if (owner) return ownerChannel(endpoint, request, owner, name);
        check(receive, 'missing join receiver');
        return applicantChannel(endpoint, request, receive);
    });
}
