import { joinConnect, openConnectClient, receiveClientGrant, type ClientNetwork, type ConnectProfile, type FillGrant }
    from '@keewebx/connect-sdk/mesh/client';
import { companion, login, pinned } from './handoff';
import { startCompanion } from './companion';
import { forgetProfile, loadProfile, saveProfile } from './profile-store';

// This channel is confined to the dedicated trusted companion origin. Only the
// signed, short-lived scope can cross it. The private key stays in IndexedDB.
const channelName = (profile: ConnectProfile) => 'connect/one/' + profile.link.admission;

export class PendingGrant {
    private readonly channel: BroadcastChannel;
    private readonly timer: ReturnType<typeof setTimeout>;

    constructor(profile: ConnectProfile, grant: FillGrant, private readonly report: (status: string) => void) {
        if (profile.link.clientKey !== grant.clientKey || profile.link.admission !== grant.admission ||
            grant.issued > Date.now() || grant.expires <= Date.now()) throw Error('Invalid authorization');
        this.channel = new BroadcastChannel(channelName(profile));
        this.timer = setTimeout(() => {
            this.close();
            report('Authorization expired');
        }, grant.expires - Date.now());
        this.channel.onmessage = event => {
            const { id } = event.data ?? {};
            if (typeof id !== 'string' || id.length !== 36 || Date.now() < grant.issued || Date.now() >= grant.expires) return;
            // Retire before a concurrent popup can claim the same grant.
            this.channel.onmessage = null;
            this.channel.postMessage({ id, grant });
            this.close();
            report('Request sent for approval');
        };
    }

    close() {
        clearTimeout(this.timer);
        this.channel.onmessage = null;
        this.channel.close();
    }
}

export function takeGrant(profile: ConnectProfile, signal: AbortSignal): Promise<FillGrant> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const id = crypto.randomUUID();
        const channel = new BroadcastChannel(channelName(profile));
        function finish(grant?: FillGrant) {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            channel.close();
            if (grant && !signal.aborted) resolve(grant);
            else reject(Error('No pending authorization'));
        }
        const stop = () => finish();
        const timer = setTimeout(stop, 3500);
        signal.addEventListener('abort', stop, { once: true });
        channel.onmessage = event => {
            if (event.data?.id === id && event.data.grant) finish(event.data.grant);
        };
        channel.postMessage({ id });
    });
}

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
            pending = new PendingGrant(profile, grant, report);
            report('Ready for one fill');
        } catch {
            if (signal.aborted) return;
            report('No authorization received. Check the owner and try again.');
            receive.disabled = false;
        }
    };
}
