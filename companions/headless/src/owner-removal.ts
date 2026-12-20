import { check, isDigest } from '@keewebx/crypto';
import { noticeInbox, route } from '@keewebx/p2p/pairing';
import { connect, type Session } from '@keewebx/p2p/session';
import type { Route } from '@keewebx/p2p/transport';
import { pairingNetwork } from './pair-device';
import { retrySession } from './retry-session';
import type { PeerOptions } from './serve';

// Removing the last member closes its catalog. Only the owner's existing
// departure inbox can reach that member, including after an offline restart.
export async function watchOwnerRemoval(options: PeerOptions, retire: () => void) {
    const { local, peer, connectivity } = options;
    check(peer.roster && peer.ownerKey === peer.key, 'missing network owner');
    const address = await noticeInbox(peer, local.publicKey);
    const room = await route(address, options.network ?? pairingNetwork(), 'notice');
    return retrySession(options, 'membership.notice_retry', async (restart, active) => {
        connectivity?.addEventListener('change', restart);
        try { await listen(options, room, active, retire); }
        finally { connectivity?.removeEventListener('change', restart); }
        return false;
    });
}

async function listen({ transport, local, peer, current }: PeerOptions, room: Route,
    active: AbortSignal, retire: () => void) {
    const done = Promise.withResolvers<void>();
    const finish = () => done.resolve();
    let session: Session | undefined;
    let committing = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    function expireAfter(ms: number) {
        clearTimeout(deadline);
        deadline = setTimeout(finish, ms);
    }
    const cancel = () => { if (!committing) finish(); };
    active.addEventListener('abort', cancel, { once: true });
    try {
        try {
            session = connect(transport, room, local, 'notice-v1', peer.key, {
                check() {
                    if (!committing) active.throwIfAborted();
                    current();
                },
                // An empty inbox can wait indefinitely. Bound only attempts
                // where the remote owner has actually begun connecting.
                negotiating() { deadline ??= setTimeout(finish, 60_000); },
                unreachable: finish,
                connected() { expireAfter(30_000); },
                async ready() {},
                async message(fields, bytes) {
                    const [kind, token, scope] = fields;
                    check(session && !committing && !bytes && fields.length === 3 && kind === 'remove' &&
                        isDigest(token) && scope === '', 'invalid network departure');
                    // Persist before acknowledging. Stop the backup sessions
                    // immediately but let this final receipt drain independently.
                    committing = true;
                    expireAfter(3000);
                    try { retire(); }
                    catch (error) { done.reject(error); return; }
                    await session.send(['ack', token]);
                },
                closed: finish
            });
        } catch {
            // A temporary discovery failure must not tear down healthy backups.
            return;
        }
        await done.promise;
    } finally {
        active.removeEventListener('abort', cancel);
        clearTimeout(deadline);
        await session?.close().catch(() => {});
    }
}
