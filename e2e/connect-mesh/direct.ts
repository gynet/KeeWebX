import type { Kdbx } from '../../core/db';
import { pairConnect, serveDirectFill } from '../../shared/connect/src/mesh/provider';
import { ConnectMembers, type ConnectLease } from '../../shared/mesh/src/connect';
import { pairTemporary } from '../../shared/p2p/src/pairing';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import { readInvitation } from '../../extensions/keewebx-mesh/invitation';
import { AppFillApproval } from '../../extensions/connect/app/mesh/approval';
import { serveDirectories } from '../../extensions/connect/app/mesh/directory';
import { KdbxFillSource } from '../../extensions/connect/app/mesh/kdbx';
import { button, channel, comparison, confirmFill, invitation, status } from './endpoint';
import { openOwnerDirectory } from './directory';

// Isolated owner and KDBX. No Headless fixture, query service or delegated grant.
export async function openDirectProvider(db: Kdbx, origin: string, signal: AbortSignal) {
    const { identity, directory, verifyDirectory } = await openOwnerDirectory();
    const members = new ConnectMembers(identity, directory);
    signal.addEventListener('abort', () => members.close(), { once: true });
    const invite = button('invite');
    const scan = button('scan');
    const autofill = document.querySelector<HTMLInputElement>('#autofill')!;
    const qr = document.querySelector<HTMLImageElement>('#owner-qr')!;
    const revoke = button('revoke');
    invite.disabled = scan.disabled = false;
    status('Vault unlocked');
    invite.onclick = scan.onclick = event => {
        if (!event.isTrusted || invite.disabled) return;
        autofill.disabled = invite.disabled = scan.disabled = true;
        void run(event.currentTarget === scan).catch(() => {
            clearInvitation();
            status('Direct session ended');
        });
    };
    function clearInvitation() {
        invitation.value = '';
        invitation.hidden = qr.hidden = true;
        qr.removeAttribute('src');
    }
    async function run(scanning: boolean) {
        let browserRequest: string | undefined;
        if (scanning) {
            const input = document.querySelector<HTMLInputElement>('#image')!;
            const image = input.files?.[0];
            input.value = '';
            if (image?.type !== 'image/png') throw Error('Expected a browser QR screenshot');
            browserRequest = await readInvitation(image, () => !signal.aborted);
            if (!browserRequest) throw Error('Unreadable browser QR');
        }
        function showInvitation(text: string) {
            if (scanning) throw Error('Unexpected Owner invitation');
            invitation.value = text;
            qr.src = invitationImage(text);
            invitation.hidden = qr.hidden = false;
        }
        if (!autofill.checked) {
            // A normal owner without the Connect provider omits connectOrigin.
            const job = await pairTemporary(channel.transport, identity, channel.network, browserRequest, {
                declaration: { role: 'owner', name: 'Lab owner', networkId: members.networkId, ownerKey: identity.publicKey },
                connectDisabled: true,
                current: () => !signal.aborted,
                invite: showInvitation,
                compare() { status('Unexpected comparison'); },
                async paired() { throw Error('Unexpected admission'); },
                complete() { status('Unexpected pairing'); },
                failed(reason, role) {
                    clearInvitation();
                    if (role !== 'connect' || reason !== 'different-network') return status('Direct session ended');
                    autofill.disabled = invite.disabled = scan.disabled = false;
                    status('Autofill via Mesh disabled');
                }
            });
            if (signal.aborted) job.stop();
            else signal.addEventListener('abort', job.stop, { once: true });
            return;
        }
        let admission: ConnectLease | undefined;
        const link = await pairConnect({
            ...channel, identity, signal, origin,
            intent: { networkId: members.networkId, browserRequest, temporary: true, name: 'Lab owner' },
            invite: showInvitation,
            confirm(code, active) {
                clearInvitation();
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
            revoke.disabled = true;
        };
        const providers = [identity.publicKey];
        void serveDirectories({
            ...channel, owner: true, signal: active, clients: [link], identity, providers, verify: verifyDirectory,
            async updateProviders(id, routes, live) {
                if (id !== link.admission || routes.size !== 1 || !routes.has(identity.publicKey) || !live()) {
                    throw Error('Unexpected directory');
                }
                return providers;
            }
        }, active, current);
        while (current()) {
            status('Listening');
            await serveDirectFill({
                ...channel, link, identity, signal: active, current, allowOrigin: site => site === origin,
                approve: (request, cancel) => approval.decide(request, cancel)
            });
        }
    }
}
