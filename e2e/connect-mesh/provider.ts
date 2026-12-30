import { ConnectVaultOwner } from '../../extensions/connect/app/mesh/owner';
import { hasMeshMembership } from '../../extensions/keewebx-mesh/store';
import { openMesh } from './dependency';
import type { ConnectMember } from '../../shared/mesh/src/connect';
import { leaveDemoNetwork, openOwnerDirectory } from './directory';
import { button, channel, comparison, decide, invitation, status } from './endpoint';
import { editDemoVault, openDemoVault } from './vault';

declare const __CONNECT_LAB_LOGIN__: string;

async function start() {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    window.addEventListener('pagehide', () => lifetime.abort(), { once: true });
    const directory = await openOwnerDirectory();
    const mesh = await openMesh(signal, hasMeshMembership);
    let db: Awaited<ReturnType<typeof openDemoVault>> | undefined = await openDemoVault(__CONNECT_LAB_LOGIN__);
    let member: ConnectMember | undefined;
    const owner = new ConnectVaultOwner({
        ...channel, ...directory, signal, mesh: mesh.access, database: () => db,
        async confirm(request, pin, cancel) {
            status('Approval required');
            const site = document.querySelector('strong')!;
            const account = document.querySelector('span')!;
            site.textContent = request.origin;
            account.textContent = pin.account;
            try {
                return await decide(document.getElementById('approval')!, 'allow', 'deny', cancel);
            } finally {
                site.textContent = account.textContent = '';
            }
        }
    });

    async function listen() {
        const current = member;
        if (!current || signal.aborted) return;
        button('listen').disabled = true;
        status('Listening');
        try {
            const result = await owner.serve(current, signal);
            if (current === member) status(result === 'sent' ? 'Delivered to client' : 'Denied');
        } catch {
            if (current === member) status('Request ended');
        } finally {
            if (current === member) button('listen').disabled = false;
        }
    }

    const clearInvitation = () => {
        invitation.hidden = true;
        invitation.value = '';
    };
    button('lock').onclick = () => {
        member = db = undefined;
        lifetime.abort();
        clearInvitation();
        for (const control of document.querySelectorAll('button')) control.disabled = true;
        status('Locked');
    };
    button('edit').onclick = () => { if (db) editDemoVault(db); };
    button('leave').onclick = async () => {
        button('leave').disabled = true;
        await leaveDemoNetwork();
        status('Mesh exit recorded');
    };
    button('revoke').onclick = () => {
        if (!member || !owner.revoke(member)) return;
        member = undefined;
        button('listen').disabled = button('revoke').disabled = true;
        button('invite').disabled = false;
        status('Revoked');
    };
    button('listen').onclick = () => void listen();
    button('invite').onclick = async event => {
        if (!event.isTrusted || button('invite').disabled) return;
        button('invite').disabled = true;
        try {
            member = await owner.invite(__CONNECT_LAB_LOGIN__, {
                invite(text) {
                    invitation.value = text;
                    invitation.hidden = false;
                    status('Copy the invitation to the Connect client tab');
                },
                confirm(code, cancel) {
                    clearInvitation();
                    return comparison(code, cancel);
                }
            }, signal);
            if (signal.aborted) return;
            button('revoke').disabled = false;
            void listen();
        } catch {
            if (!signal.aborted) {
                status('Pairing ended');
                button('invite').disabled = false;
            }
        } finally { clearInvitation(); }
    };
    button('invite').disabled = false;
    status('Vault unlocked');
}

start().catch(() => status('Provider unavailable'));
