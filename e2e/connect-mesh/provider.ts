import { ConnectVaultOwner } from '../../extensions/connect/app/mesh/owner';
import { hasMeshMembership } from '../../extensions/keewebx-mesh/store';
import { openMesh } from './dependency';
import type { ConnectMember } from '../../shared/mesh/src/connect';
import { leaveDemoNetwork, openOwnerDirectory } from './directory';
import { button, channel, comparison, confirmFill, invitation, status } from './endpoint';
import { openDelegatingOwner } from './owner-fixture';
import { editDemoVault, openDemoVault } from './vault';

declare const __CONNECT_LAB_LOGIN__: string;

async function start() {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    window.addEventListener('pagehide', () => lifetime.abort(), { once: true });
    let db: Awaited<ReturnType<typeof openDemoVault>> | undefined = await openDemoVault(__CONNECT_LAB_LOGIN__);
    const delegation = location.pathname === '/delegate' ? await openDelegatingOwner(signal) : undefined;
    const directory = delegation ?? await openOwnerDirectory();
    const mesh = await openMesh(signal, delegation ?
        async () => directory.directory().network.phase === 'joined' : hasMeshMembership);
    let member: ConnectMember | undefined;
    let delegated = false;
    const owner = new ConnectVaultOwner({
        ...channel, ...directory, signal, mesh: mesh.access, database: () => db, confirm: confirmFill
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
    if (delegation) {
        button('delegate').onclick = async event => {
            if (!event.isTrusted || !member || button('delegate').disabled) return;
            button('revoke').disabled = button('delegate').disabled = true;
            status('Sending grant');
            try {
                await owner.delegate(member, { ...delegation.policy, confirm: async () => event.isTrusted }, signal);
                delegated = true;
                button('revoke').disabled = false;
                status('Delegated');
            } catch {
                if (!signal.aborted) status('Delegation interrupted');
            }
        };
    } else {
        button('listen').onclick = () => void listen();
        button('edit').onclick = () => { if (db) editDemoVault(db); };
        button('leave').onclick = async () => {
            button('leave').disabled = true;
            await leaveDemoNetwork();
            status('Mesh exit recorded');
        };
    }
    button('revoke').onclick = async event => {
        if (!event.isTrusted || !member) return;
        if (delegated) {
            button('revoke').disabled = true;
            try {
                await owner.revokeDelegated(member, signal);
                delegated = false;
            } catch {
                if (!signal.aborted) status('Withdrawal unconfirmed');
                return;
            }
        } else if (!owner.revoke(member)) return;
        if (signal.aborted) return;
        button(delegation ? 'delegate' : 'listen').disabled = true;
        member = undefined;
        button('revoke').disabled = true;
        button('invite').disabled = !!delegation;
        status('Revoked');
    };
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
            if (delegation) {
                button('delegate').disabled = false;
                status('Ready to delegate');
            } else void listen();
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
