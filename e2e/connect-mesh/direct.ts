import type { Kdbx } from '../../core/db';
import { pairConnect, sendDirectDirectory, serveDirectFill } from '../../shared/connect/src/mesh/provider';
import { ConnectMembers, type ConnectLease } from '../../shared/mesh/src/connect';
import { AppFillApproval } from '../../extensions/connect/app/mesh/approval';
import { KdbxFillSource } from '../../extensions/connect/app/mesh/kdbx';
import { button, channel, comparison, confirmFill, invitation, status } from './endpoint';
import { openOwnerDirectory } from './directory';

// Isolated owner and KDBX. No Headless fixture, query service or delegated grant.
export async function openDirectProvider(db: Kdbx, origin: string, signal: AbortSignal) {
    const { identity, directory, verifyDirectory } = await openOwnerDirectory();
    const members = new ConnectMembers(identity, directory);
    signal.addEventListener('abort', () => members.close(), { once: true });
    const invite = button('invite');
    const publish = button('directory');
    const revoke = button('revoke');
    invite.disabled = false;
    status('Vault unlocked');
    invite.onclick = event => {
        if (!event.isTrusted || invite.disabled) return;
        invite.disabled = true;
        void run().catch(() => status('Direct session ended'));
    };
    async function run() {
        let admission: ConnectLease | undefined;
        const link = await pairConnect({
            ...channel, identity, signal, origin, intent: { networkId: members.networkId },
            invite(text) {
                invitation.value = text;
                invitation.hidden = false;
            },
            confirm(code, active) {
                invitation.value = '';
                invitation.hidden = true;
                return comparison(code, active);
            },
            async prepareAdmission(candidate, active) {
                await verifyDirectory();
                admission = await members.admit(candidate, active);
            }
        });
        if (!admission) throw Error('Admission missing');
        const lease = admission;
        const active = AbortSignal.any([signal, lease.signal]);
        const current = () => !active.aborted && lease.permits(link.clientKey, origin);
        const source = new KdbxFillSource(() => current() ? db : undefined, origin);
        const approval = new AppFillApproval({
            epoch: () => Number(!current()), permits: lease.permits,
            select: site => source.select(site), read: pin => source.read(pin),
            confirm: async (request, pin, cancel) => {
                await verifyDirectory();
                if (!await confirmFill(request, pin, cancel)) return false;
                await verifyDirectory();
                return current();
            }
        });
        revoke.disabled = false;
        revoke.onclick = event => {
            if (!event.isTrusted) return;
            members.revoke(lease.member);
            publish.disabled = revoke.disabled = true;
        };
        const send = async () => {
            publish.disabled = true;
            await sendDirectDirectory(channel, identity, link, [identity.publicKey], active);
            publish.disabled = !current();
        };
        publish.onclick = event => {
            if (event.isTrusted && !publish.disabled) void send().catch(() => status('Directory interrupted'));
        };
        await send();
        while (current()) {
            status('Listening');
            await serveDirectFill({
                ...channel, link, identity, signal: active, current, allowOrigin: site => site === origin,
                approve: (request, cancel) => approval.decide(request, cancel)
            });
        }
    }
}
