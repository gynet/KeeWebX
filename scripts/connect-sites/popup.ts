import { browserScope, joinConnect, type ClientNetwork, type ConnectOwnerReview } from '../../shared/connect/src/mesh/client';
import { ConnectDiscovery, PairedDirectory, type DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
import { LoginPicker } from '../../extensions/connect/client/mesh/picker';
import { checkPairing, forgetPairing, rememberSite, siteProfile } from '../../extensions/connect/client/mesh/profile-store';
import { currentSite, FormSession, verifySite } from './target';

interface Channel extends ClientNetwork { invitationImage(text: string): string }

const picker = new LoginPicker();
const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const status = (text: string) => { element('status').textContent = text; };
const qr = element('qr') as HTMLImageElement;
const search = button('search');
const pair = button('pair');
const cancel = button('cancel');
const relay = element('allow-relay') as HTMLInputElement;
const trusted = (e: Event) => e.isTrusted && document.hasFocus() && !document.hidden;

type Site = Awaited<ReturnType<typeof currentSite>>;
type Profile = NonNullable<Awaited<ReturnType<typeof siteProfile>>>;

function confirm(code: string, signal: AbortSignal, owner?: ConnectOwnerReview) {
    signal.throwIfAborted();
    qr.hidden = true;
    qr.removeAttribute('src');
    if (!owner) return Promise.resolve(false);
    element('compare').hidden = false;
    status('Check that both devices show the same code and access for HTTPS sites.');
    element('owner').textContent = owner.name + ' · ' + owner.key.slice(-10);
    document.querySelector('code')!.textContent = code.slice(0, 5) + ' ' + code.slice(5);
    return new Promise<boolean>(resolve => {
        const consent = button('yes');
        const deny = () => finish(false);
        function finish(allow: boolean) {
            signal.removeEventListener('abort', deny);
            consent.onclick = null;
            element('compare').hidden = true;
            document.querySelector('code')!.textContent = '';
            resolve(allow);
        }
        signal.addEventListener('abort', deny, { once: true });
        consent.onclick = e => { if (trusted(e)) finish(true); };
    });
}

async function enroll(site: Site, signal: AbortSignal, channel: Channel) {
    relay.disabled = true;
    pair.hidden = true;
    cancel.hidden = false;
    status('Waiting for your device…');
    try {
        await verifySite(site, signal);
        const profile = await joinConnect({ ...channel, origin: browserScope, temporary: true, signal, confirm,
            showRequest(text) {
                signal.throwIfAborted();
                qr.src = channel.invitationImage(text);
                qr.hidden = false;
                status('On the network owner, open Mesh → Devices → Add device and scan this code. It expires in two minutes.');
            }
        });
        await verifySite(site, signal);
        await rememberSite(profile);
        signal.throwIfAborted();
        start(site, profile, signal, channel);
    } catch {
        if (signal.aborted) return;
        qr.hidden = cancel.hidden = true;
        qr.removeAttribute('src');
        pair.hidden = false;
        status('Pairing ended. Check Autofill via Mesh and the connection on both devices.');
    } finally { relay.disabled = false; }
}

class LoginSearch {
    private discovery: ConnectDiscovery;
    private readonly controller = new AbortController();
    private readonly form: FormSession;
    private stage: 'connecting' | 'listing' | 'approval' | 'done' = 'connecting';
    private timer?: ReturnType<typeof setTimeout>;
    private collect?: ReturnType<typeof setTimeout>;
    private directoryPending = true;

    constructor(site: Site, private readonly profile: Profile, lifetime: AbortSignal, channel: Channel,
        private readonly directory: PairedDirectory) {
        const { signal } = this.controller;
        this.form = new FormSession(site, this.controller);
        this.discovery = new ConnectDiscovery({ ...channel, profile, providers: this.directory, origin: site.origin, signal,
            current: () => !signal.aborted && !document.hidden && site.current(),
            deliver: async (fields, active) => {
                await checkPairing(profile);
                await this.form.deliver(fields, active);
            },
            onChange: view => this.changed(view)
        });
        lifetime.addEventListener('abort', () => this.controller.abort(), { once: true, signal });
        signal.addEventListener('abort', () => this.finish('Login form unavailable or changed. Reopen KeeWebX on a visible, empty sign-in form that posts to this site.', true), { once: true });
    }

    async run() {
        relay.disabled = true;
        const { signal } = this.controller;
        cancel.hidden = false;
        search.hidden = true;
        status('Checking this sign-in form…');
        this.timer = setTimeout(() => this.finish('Request expired. Find logins again.'), 60_000);
        try {
            await this.form.connect();
            await checkPairing(this.profile);
            signal.throwIfAborted();
            status('Finding online devices…');
            this.discovery.prepare();
            void this.directory.refresh(signal).then(() => {
                if (!signal.aborted) this.discovery.directoryChanged();
            }).catch(() => {}).finally(() => {
                this.directoryPending = false;
                if (this.stage === 'connecting') this.changed(this.discovery.snapshot);
            });
        } catch { this.controller.abort(); }
    }

    private changed(view: DiscoverySnapshot) {
        if (this.stage === 'connecting') {
            if (view.sources.some(s => s.online)) {
                // Give other live channels a short chance to join the selection.
                // Never wait for offline peers or for the directory refresh.
                if (!view.checking && !this.directoryPending) this.list();
                else this.collect ??= setTimeout(() => this.list(), 350);
            } else {
                clearTimeout(this.collect);
                this.collect = undefined;
                if (!view.checking && !this.directoryPending) this.finish('No device ready. Keep KeeWebX open and unlocked. Check vault access and the connection.');
            }
            return;
        }
        if (this.stage !== 'listing') return;
        if (view.checking) status('Looking for logins…');
        else if (!view.accounts.length) {
            this.finish(view.sources.some(s => s.status === 'ready') ?
                'No shared login matches this site. Check the entry URL and vault access.' :
                'No device responded. Keep KeeWebX open and unlocked.');
            return;
        } else status('Choose one login.');
        this.picker(view);
    }

    private list() {
        if (this.stage !== 'connecting') return;
        this.stage = 'listing';
        try { this.discovery.searchOnline(); }
        catch { this.finish('Device disconnected. Find logins again.'); }
    }

    private picker(view: DiscoverySnapshot) {
        picker.render(view, async (account, row) => {
            if (this.stage !== 'listing') return;
            this.stage = 'approval';
            picker.clear();
            status('Approve on ' + row.provider.name + '.');
            try {
                await this.form.check();
                await checkPairing(this.profile);
                const result = await this.discovery.requestAccount(account, row);
                this.finish(result === 'filled' ? 'Filled. Review the form before signing in.' : 'Request declined or no longer authorized.',
                    result === 'filled');
            } catch { this.finish('Request ended. Check the selected device and try again.'); }
        });
    }

    private finish(message: string, closeOnly = false) {
        if (this.stage === 'done') return;
        this.stage = 'done';
        clearTimeout(this.timer);
        clearTimeout(this.collect);
        this.controller.abort();
        picker.clear();
        if (stop.signal.aborted) return;
        relay.disabled = false;
        status(message);
        cancel.hidden = !closeOnly;
        if (closeOnly) {
            cancel.textContent = 'Close';
            element('disclosure').hidden = true;
            search.hidden = true;
            return;
        }
        search.textContent = 'Find logins';
        search.hidden = false;
    }
}

function directoryFor(profile: Profile, channel: Channel, signal: AbortSignal) {
    return new PairedDirectory(channel, profile, profile.providers, keys => {
        if (!signal.aborted) void rememberSite(profile, keys).catch(() => {});
    });
}

function start(site: Site, profile: Profile, signal: AbortSignal, channel: Channel, find = false) {
    const directory = directoryFor(profile, channel, signal);

    const browser = profile.link.origin === browserScope;
    element('scope').textContent = browser ? 'HTTPS sites' : 'This site only';
    button('forget').textContent = browser ? 'Forget this browser on all sites' : 'Forget this site';
    element('client').textContent = 'Connect browser · ' + profile.link.clientKey.slice(-10);
    element('manage').hidden = element('disclosure').hidden = false;
    cancel.hidden = true;
    button('forget').onclick = async event => {
        if (!trusted(event)) return;
        stop.abort();
        try { await forgetPairing(profile); window.close(); }
        catch { status('Could not forget the pairing. Check browser storage.'); }
    };
    search.hidden = false;
    status(profile.providers ? 'Ready to search online devices.' : 'Allow autofill for this browser in Mesh → Vaults.');
    search.onclick = event => {
        if (!trusted(event) || signal.aborted) return;
        void new LoginSearch(site, profile, signal, channel, directory).run();
    };
    if (find) void new LoginSearch(site, profile, signal, channel, directory).run();
}

const stop = new AbortController();
stop.signal.addEventListener('abort', () => {
    relay.disabled = true;
    element('manage').hidden = element('disclosure').hidden = true;
    pair.hidden = search.hidden = qr.hidden = true;
    qr.removeAttribute('src');
    picker.clear();
    cancel.hidden = false;
    cancel.textContent = 'Close';
    if (!element('status').textContent?.startsWith('Filled.')) {
        status('Request ended. Click the KeeWebX icon on the sign-in page to try again.');
    }
});
window.addEventListener('pagehide', () => stop.abort(), { once: true });
document.addEventListener('visibilitychange', () => { if (document.hidden) stop.abort(); });
cancel.onclick = event => { if (trusted(event)) { stop.abort(); window.close(); } };

type CreateChannel = (site: Site, signal: AbortSignal) => Channel;

async function open(create: CreateChannel) {
    if (window !== top || !isSecureContext) return;
    const site = await currentSite(stop);
    await verifySite(site, stop.signal);
    const channel = create(site, stop.signal);
    element('site').textContent = site.origin;
    const profile = await siteProfile(site.origin);
    await verifySite(site, stop.signal);
    if (profile) {
        start(site, profile, stop.signal, channel, true);
        return;
    }
    pair.hidden = false;
    status('Pair this browser once for HTTPS sites. Only matching accounts from allowed vaults will appear. Each fill needs approval.');
    pair.onclick = event => { if (trusted(event)) void enroll(site, stop.signal, channel); };
}

export function mountPopup(create: CreateChannel) {
    void open(create).catch(() => {
        stop.abort();
        element('site').textContent = 'Site unavailable';
        status('Open this window from the KeeWebX icon. Some sites block connections to a separate window.');
    });
}
