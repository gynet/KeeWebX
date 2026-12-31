import { check, isDigest } from '@keewebx/crypto';
import { pairTemporary, type PairFailure, type PairReview } from '@keewebx/p2p/pairing';
import { defaultDiscoveryRelays, type Network, type PairTransport } from '@keewebx/p2p/transport';
import type { pairTerminal } from './pair-terminal';
import type { openProfile } from './profile';

type Outcome = 'paired' | 'cancelled' | 'save-failed' | 'unconfirmed' | PairFailure;

// Match the browser's discovery services. A running node can also supply
// a callback for requesting a temporary relay after direct negotiation fails.
export function pairingNetwork(): Network {
    return {
        relays: defaultDiscoveryRelays(),
        stun: ['stun:stun.l.google.com:19302']
    };
}

// A fresh Headless node can join only as a backup for the scanner's own network.
// Never interpret a role-neutral QR as proof that a scanner owns the network.
function backupOwner(review: PairReview) {
    return review.kind === 'backup' && review.local.role === 'headless' && review.remote.role === 'owner' &&
        review.ownerKey === review.key && isDigest(review.networkId);
}

export async function issueInvitation(transport: PairTransport, profile: Awaited<ReturnType<typeof openProfile>>,
    terminal: ReturnType<typeof pairTerminal>, signal: AbortSignal, network = pairingNetwork(),
    deviceName = 'Headless'): Promise<Outcome> {
    if (signal.aborted) return 'cancelled';
    const attempt = new AbortController();
    const done = Promise.withResolvers<Outcome>();
    let job: Awaited<ReturnType<typeof pairTemporary>> | undefined;
    let approved: PairReview | undefined;
    let saved = false;
    const current = () => !signal.aborted && !attempt.signal.aborted;
    const authorized = (review: PairReview) => current() && backupOwner(review) &&
        approved?.key === review.key && approved.networkId === review.networkId;
    function finish(result: Outcome) {
        if (attempt.signal.aborted) return;
        attempt.abort();
        done.resolve(saved && result !== 'paired' ? 'unconfirmed' : result);
    }
    function cancel() { finish('cancelled'); }
    signal.addEventListener('abort', cancel, { once: true });
    try {
        profile.ensureCurrent();
        job = await pairTemporary(transport, profile.local, network, undefined, {
            current, declaration: { role: 'headless', name: deviceName },
            invite: terminal.invite,
            compare(code, review) {
                if (!current() || !backupOwner(review)) return finish('interrupted');
                void terminal.confirm(code, attempt.signal).then(async confirmed => {
                    if (!confirmed || !current()) return cancel();
                    profile.ensureCurrent();
                    approved = review;
                    await job?.accept();
                }).catch(() => finish('interrupted'));
            },
            async beforeAccept(review) {
                profile.ensureCurrent();
                return authorized(review);
            },
            async paired(peer, review) {
                check(authorized(review) && peer.key === review.key && peer.networkId === review.networkId &&
                    peer.ownerKey === review.key && peer.roster === true, 'unexpected pairing');
                try {
                    await profile.save(peer, current);
                    saved = true;
                } catch (error) {
                    finish('save-failed');
                    throw error;
                }
            },
            complete() { finish('paired'); },
            failed(reason) { finish(reason ?? 'interrupted'); }
        });
        return await done.promise;
    } finally {
        signal.removeEventListener('abort', cancel);
        attempt.abort();
        job?.stop();
    }
}
