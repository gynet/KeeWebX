import { isConnectOwnerInvitation, joinConnect, openConnectClient, receiveClientGrant, type ClientNetwork }
    from '@keewebx/connect-sdk/mesh/client';
import { companion, login, pinned } from './handoff';
import { startCompanion } from './companion';
import { forgetProfile, loadProfile, saveProfile } from './profile-store';
import { PendingGrant, takeGrant } from './pending-grant';

export function mountClient(network: ClientNetwork, allowDirectLab = false) {
    if (!pinned || window.top !== window || location.origin !== companion || !isSecureContext) return;
    const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
    const output = document.querySelector('output')!;
    const report = (text: string) => { output.textContent = text; };
    const direct = allowDirectLab && location.hostname === 'client.keewebx.test';
    // Never retry a refused or interrupted delegated route through the owner.
    if (location.href === companion + '/') {
        const stop = startCompanion(async (origin, signal) => {
            const profile = await loadProfile(origin);
            if (direct && localStorage.getItem('direct') === profile.link.admission) {
                return openConnectClient(network, profile, origin, signal);
            }
            const grant = await takeGrant(profile, signal);
            return { mode: 'member', network, profile, grant };
        }, report);
        const cancel = button('cancel');
        if (cancel && stop) cancel.onclick = () => { stop(); window.close(); };
        return;
    }
    if (location.href !== companion + '/join' || window.opener) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const invitation = document.querySelector('textarea')!;
    const receive = button('receive');
    const join = button('join');
    const forget = button('forget');
    let pending: PendingGrant | undefined;
    const end = () => {
        lifetime.abort();
        pending?.close();
        invitation.value = '';
        output.textContent = 'Session closed';
        receive.disabled = join.disabled = true;
    };
    window.addEventListener('pagehide', end, { once: true });
    if (forget) forget.onclick = async event => {
        if (!event.isTrusted) return;
        end();
        try {
            await forgetProfile(login);
            location.reload();
        } catch { report('Could not remove this pairing. Check browser storage.'); }
    };

    function confirm(code: string, active: AbortSignal): Promise<boolean> {
        active.throwIfAborted();
        report('Compare both codes');
        const panel = document.getElementById('compare')!;
        const label = document.querySelector('code')!;
        label.textContent = code;
        panel.hidden = false;
        return new Promise(resolve => {
            const stop = () => finish(false);
            function finish(approved: boolean) {
                button('matches').onclick = button('reject').onclick = null;
                active.removeEventListener('abort', stop);
                label.textContent = '';
                panel.hidden = true;
                resolve(approved);
            }
            active.addEventListener('abort', stop, { once: true });
            button('matches').onclick = event => { if (event.isTrusted && document.hasFocus()) finish(true); };
            button('reject').onclick = stop;
        });
    }

    join.onclick = async event => {
        if (!event.isTrusted || signal.aborted || join.disabled) return;
        const text = invitation.value.trim();
        invitation.value = '';
        join.disabled = true;
        report('Pairing');
        try {
            if (!isConnectOwnerInvitation(text, direct)) throw Error('Invalid invitation');
            const profile = await joinConnect({ ...network, invitation: text, origin: login, signal, confirm });
            signal.throwIfAborted();
            await saveProfile(profile);
            signal.throwIfAborted();
            if (direct) localStorage.setItem('direct', profile.link.admission);
            receive.hidden = false;
            report('Paired');
        } catch {
            if (signal.aborted) return;
            report('Pairing ended');
            join.disabled = false;
        }
    };
    receive.onclick = async event => {
        if (!event.isTrusted || receive.hidden || receive.disabled || signal.aborted) return;
        receive.disabled = true;
        report('Waiting for grant');
        try {
            if (direct) localStorage.removeItem('direct');
            const profile = await loadProfile(login);
            const grant = await receiveClientGrant(network, profile, signal);
            signal.throwIfAborted();
            pending = new PendingGrant(profile, grant, message => {
                report(message + (direct ? '' : '. Pair again for a new request.'));
            });
            report('Ready for one fill');
        } catch {
            if (signal.aborted) return;
            report('No authorization received. Check the owner and try again.');
            receive.disabled = false;
        }
    };
}
