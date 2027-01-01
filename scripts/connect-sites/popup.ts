import { browserScope, joinConnect, type ClientNetwork, type ConnectOwnerReview } from '../../shared/connect/src/mesh/client';
import { ConnectDiscovery, PairedDirectory, type DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
import { setupSettings } from './settings';
import { claimPicker } from './picker-lock';
import { SiteReminders } from './reminders';
import { reminderChoice, warmRelay } from './reminder-request';
import { SearchBudget, type DirectoryState } from './search-budget';
import { LoginPicker } from '../../extensions/connect/client/mesh/picker';
import { checkPairing, forgetPairing, rememberSite, siteProfile } from '../../extensions/connect/client/mesh/profile-store';
import { currentSite, FormSession, FormUnavailable, verifySite } from './target';

interface Channel extends ClientNetwork {
    invitationImage(text: string): string;
    forgetRelay?(): Promise<void>;
}

const picker = new LoginPicker();
const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const status = (text: string) => { element('status').textContent = text; };
const qr = element('qr') as HTMLImageElement;
const search = button('search');
const pair = button('pair');
const cancel = button('cancel');
const connection = element('connection-mode') as HTMLFieldSetElement;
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
    settings.setBusy(true);
    connection.disabled = true;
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
    } finally { if (!signal.aborted) { connection.disabled = false; settings.setBusy(false); } }
}

class LoginSearch {
    private discovery: ConnectDiscovery;
    private readonly controller = new AbortController();
    private readonly budget = new SearchBudget(this.controller.signal);
    private readonly form: FormSession;
    private readonly reminders: SiteReminders;
    private selected?: string;
    private acknowledged = false;
    private wakeTimer?: ReturnType<typeof setTimeout>;
    private retry?: ReturnType<typeof setTimeout>;
    private target?: string;
    private requestSingle = false;
    private attempts = 0;
    private stage: 'connecting' | 'listing' | 'approval' | 'offline' | 'done' = 'connecting';
    private timer?: ReturnType<typeof setTimeout>;
    private collect?: ReturnType<typeof setTimeout>;
    private directoryState: DirectoryState = 'pending';

    constructor(private readonly site: Site, private readonly profile: Profile, lifetime: AbortSignal, private readonly channel: Channel,
        private readonly directory: PairedDirectory) {
        const { signal } = this.controller;
        this.form = new FormSession(site, this.controller);
        this.reminders = new SiteReminders(profile, directory, () => !document.hidden && site.current(), key => {
            if (this.stage !== 'approval' || key !== this.selected) return;
            this.acknowledged = true;
            clearTimeout(this.wakeTimer);
            status('Your device received the request. Review it in KeeWebX.');
        }, signal, site.transport);
        this.discovery = this.createDiscovery();
        lifetime.addEventListener('abort', () => this.controller.abort(), { once: true, signal });
        signal.addEventListener('abort', () => this.finish('Request ended. Reopen KeeWebX from the sign-in page.', true), { once: true });
    }

    private async verifyRequest() {
        try { await this.form.check(); }
        catch (error) {
            this.finish(error instanceof FormUnavailable ? error.message : 'The sign-in page changed. Click the key again.', true);
            return false;
        }
        try { await checkPairing(this.profile); }
        catch {
            this.finish('Could not verify this browser’s pairing. Check Settings and browser storage.', true);
            return false;
        }
        return !this.controller.signal.aborted;
    }

    private createDiscovery() {
        const { site, channel, profile, target, reminders } = this;
        const { signal } = this.controller;
        return new ConnectDiscovery({ ...channel, profile, providers: target ? [target] : this.directory,
            reminders, origin: site.origin, signal, lifetimeMs: this.budget.remaining,
            silentMs: target ? 10_000 : this.budget.silentMs, presence: this.budget.presence,
            current: () => this.budget.remaining > 0 && !document.hidden && site.current() && (!target || this.directory.keys.includes(target)),
            deliver: async (fields, active) => {
                await checkPairing(profile);
                await this.form.deliver(fields, active);
            },
            onChange: view => this.changed(view)
        });
    }

    private async offline(view: DiscoverySnapshot) {
        if (this.target) {
            if (++this.attempts >= 4) return this.finish('Device still unavailable. Open KeeWebX and find logins again.');
            this.retry ??= setTimeout(() => {
                this.retry = undefined;
                if (this.stage === 'connecting') this.discovery.prepare();
            }, 350);
            return;
        }
        this.stage = 'offline';
        this.clearReminders();
        // A push subscription says nothing about reachability. Retry a silent
        // scan even when reminders are available, without sending a push.
        if (this.budget.takeRetry(view, this.directoryState)) {
            this.discovery.close();
            try {
                settings.setBusy(true);
                if (!await this.verifyRequest()) return;
                settings.setBusy(false);
                status('Rechecking online devices…');
                this.discovery = this.createDiscovery();
                this.prepare();
                void this.offerDuringRetry();
            } catch { this.finish('Could not restart device discovery. Check the connection and try again.'); }
            return;
        }
        const options = await this.reminders.targets().catch(() => []);
        if (this.controller.signal.aborted) return;
        if (!options.length) {
            return this.finish(this.site.reminderAttempted
                ? 'No device ready. Open KeeWebX and unlock the vault. Reopen the picker to send another reminder.'
                : 'No device ready. Keep KeeWebX open and unlocked. Check vault access and the connection.');
        }
        this.discovery.close();
        status('Could not reach a device. Check that KeeWebX is open and unlocked, or send a reminder.');
        search.textContent = 'Find logins again';
        search.hidden = false;
        this.showReminders(options, 'offline');
    }

    private async offerDuringRetry() {
        if (!this.directory.confirmed) return;
        const scan = this.discovery;
        const options = await this.reminders.targets().catch(() => []);
        if (this.controller.signal.aborted || this.stage !== 'connecting' || scan !== this.discovery ||
            this.target || scan.snapshot.sources.some(s => s.responding || s.online)) return;
        const current = options.filter(o => this.directory.keys.includes(o.key));
        if (current.length) this.showReminders(current, 'connecting');
    }

    private showReminders(options: { key: string; label: string }[], stage: 'connecting' | 'offline') {
        const container = element('reminders');
        const hint = document.createElement('small');
        hint.textContent = 'Optional. A reminder asks this device to approve a single match.';
        container.append(hint);
        container.hidden = false;
        for (const { key, label } of options) {
            const invite = document.createElement('button');
            invite.className = 'secondary';
            invite.textContent = 'Remind ' + label;
            invite.onclick = e => {
                if (!trusted(e) || this.stage !== stage || this.target || !invite.isConnected ||
                    !this.directory.keys.includes(key) || this.discovery.snapshot.sources.some(s => s.responding || s.online)) return;
                settings.setBusy(true);
                search.hidden = true;
                // Narrowing notifies synchronously. Pause UI transitions until
                // the original form and pairing have been checked again.
                this.stage = 'offline';
                this.target = key;
                this.requestSingle = true;
                this.clearReminders();
                if (stage === 'connecting') {
                    try { this.discovery.focusOn(key); }
                    catch { return this.finish('Device access changed. Find logins again.'); }
                }
                void this.wake(key, true, stage === 'connecting');
            };
            container.append(invite);
        }
    }

    private clearReminders() {
        const container = element('reminders');
        container.hidden = true;
        container.replaceChildren();
    }

    private async wake(key: string, searchAgain: boolean, keepScan = false) {
        try {
            if (this.acknowledged || this.controller.signal.aborted) return;
            if (!await this.verifyRequest()) return;
            if (!this.directory.keys.includes(key)) return this.finish('Device access changed. Find logins again.');
            const responding = keepScan && this.discovery.snapshot.sources.some(s => s.online || s.responding);
            const pending = responding ? undefined : this.reminders.wake(key);
            if (searchAgain) {
                // Do not serialize discovery behind the push service. The
                // only wire action before a signed ready is device discovery.
                status('Connecting to your device…');
                if (!responding) void warmRelay(this.channel.network, this.controller.signal);
                if (!keepScan) this.discovery = this.createDiscovery();
                settings.setBusy(false);
                this.stage = 'connecting';
                this.discovery.prepare();
            }
            if (!pending) return;
            const result = await pending;
            if (this.controller.signal.aborted || this.acknowledged ||
                this.stage !== (searchAgain ? 'connecting' : 'approval')) return;
            if (!searchAgain && result === 'unbound') return;
            status(result === 'accepted' ? 'Push service accepted the reminder. Waiting for KeeWebX…' :
                result === 'throttled' ? 'Reminder already attempted. Open KeeWebX to continue.' :
                'Could not confirm the reminder. Open KeeWebX and unlock the vault.');
        } catch { this.controller.abort(); }
    }

    private async retrySearch() {
        try {
            if (!await this.verifyRequest()) return;
            if (this.stage === 'listing' && this.directory.keys.includes(this.target!)) {
                settings.setBusy(false);
                this.discovery.searchOnline();
            }
            else this.controller.abort();
        } catch { this.controller.abort(); }
    }

    leaveForSettings() {
        this.finish('Find logins to search again.');
    }

    retryWithoutReminder() {
        if (this.stage === 'offline' && !this.target && !search.hidden) this.finish('Finding online devices…');
    }

    async run() {
        settings.setBusy(true);
        connection.disabled = true;
        cancel.hidden = false;
        search.hidden = true;
        status('Checking this sign-in form…');
        this.timer = setTimeout(() => this.finish('Request expired. Find logins again.'), this.budget.remaining);
        try {
            if (!await this.verifyRequest()) return;
            settings.setBusy(false);
            status('Finding online devices…');
            this.prepare();
        } catch { this.finish('Could not start device discovery. Check the connection and try again.'); }
    }

    private prepare() {
        const { signal } = this.controller;
        this.stage = 'connecting';
        // Reuse only a directory authenticated during this search. A new search
        // always starts with a fresh exchange, even with previously saved keys.
        if (this.directoryState === 'verified') return this.discovery.prepare();
        this.directoryState = 'pending';
        this.discovery.prepare();
        // Keep the longer TURN window only for a responding directory.
        const scan = new AbortController();
        let outcome: DirectoryState = 'failed';
        const silence = setTimeout(() => {
            if (!this.directory.responding) {
                outcome = 'silent';
                scan.abort();
            }
        }, this.budget.silentMs);
        const limit = setTimeout(() => scan.abort(), 20_000);
        const discovery = this.discovery;
        const previousKeys = this.directory.keys;
        void this.directory.refresh(AbortSignal.any([signal, scan.signal])).then(keys => {
            if (signal.aborted) return;
            // A late signed update may revoke the target, but it must never
            // add devices to a reminder or restart the original scan.
            if (this.target) {
                if (!keys.includes(this.target)) this.finish('Device access changed. Find logins again.');
                return;
            }
            if (previousKeys.some(key => !keys.includes(key))) this.clearReminders();
            discovery.directoryChanged();
            outcome = 'verified';
        }).catch(() => {}).finally(() => {
            clearTimeout(silence);
            clearTimeout(limit);
            if (signal.aborted || this.target || discovery !== this.discovery) return;
            this.directoryState = outcome;
            if (this.stage === 'connecting') this.changed(this.discovery.snapshot);
        });
    }

    private changed(view: DiscoverySnapshot) {
        if (this.stage === 'connecting') {
            const ready = !!this.target || this.directoryState !== 'pending';
            if (view.sources.some(s => s.online)) {
                this.clearReminders();
                // Give other live channels a short chance to join the selection.
                // Never wait for offline peers or for the directory refresh.
                if (!view.checking && ready) this.list();
                else this.collect ??= setTimeout(() => this.list(), 350);
            } else {
                clearTimeout(this.collect);
                this.collect = undefined;
                if (view.sources.some(s => s.responding)) {
                    this.clearReminders();
                    status('Connecting to your device…');
                }
                if (!view.checking && ready && !this.retry) void this.offline(view);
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
        if (this.target) {
            settings.setBusy(true);
            return void this.retrySearch();
        }
        try { this.discovery.searchOnline(); }
        catch { this.finish('Device disconnected. Find logins again.'); }
    }

    private picker(view: DiscoverySnapshot) {
        const request: Parameters<LoginPicker['render']>[1] = async (account, row) => {
            if (this.stage !== 'listing') return;
            this.stage = 'approval';
            settings.setBusy(true);
            picker.clear();
            status('Approve on ' + row.provider.name + '.');
            try {
                if (!await this.verifyRequest()) return;
                this.selected = row.provider.id;
                if (this.reminders.canRemindSelection(row.provider.id)) {
                    this.wakeTimer = setTimeout(() => { void this.wake(row.provider.id, false); }, 2500);
                }
                const result = await this.discovery.requestAccount(account, row);
                if (result === 'filled') {
                    // The isolated form adapter has acknowledged both writes.
                    this.finish('Filled. Review the form before signing in.', true);
                    stop.abort();
                } else this.finish('Request declined or no longer authorized.');
            } catch {
                clearTimeout(this.wakeTimer);
                if (this.selected && this.reminders.canRemindSelection(this.selected) && !this.target) {
                    // An interrupted selection never survives the lost channel.
                    // Reconnect only to this peer and require a fresh choice.
                    const targets = await this.reminders.targets().catch(() => []);
                    if (targets.some(t => t.key === this.selected) && !this.controller.signal.aborted) {
                        this.stage = 'offline';
                        this.target = this.selected;
                        this.discovery.close();
                        this.wakeTimer = setTimeout(() => void this.wake(row.provider.id, true), 2500);
                        status('Device disconnected. Waiting to reconnect…');
                        return;
                    }
                }
                this.finish('Request ended. Check the selected device and try again.');
            }
        };
        if (!view.checking && this.requestSingle && this.target) {
            this.requestSingle = false;
            const choice = reminderChoice(view, this.target);
            if (choice && !document.hidden && document.hasFocus()) {
                request(choice.account, choice.row);
                return;
            }
        }
        picker.render(view, request);
    }

    private finish(message: string, closeOnly = false) {
        if (this.stage === 'done') return;
        this.stage = 'done';
        activeSearch = undefined;
        clearTimeout(this.timer);
        clearTimeout(this.retry);
        clearTimeout(this.wakeTimer);
        this.clearReminders();
        clearTimeout(this.collect);
        this.controller.abort();
        picker.clear();
        if (stop.signal.aborted) return;
        connection.disabled = false;
        settings.setBusy(false);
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
        if (!trusted(event) || signal.aborted || !settings.active || button('forget').disabled) return;
        // Finish storage cleanup before closing the verified window.
        forgetting = true;
        stop.abort();
        try {
            await forgetPairing(profile);
        } catch { return status('Could not forget the pairing. Check browser storage.'); }
        try {
            await channel.forgetRelay?.();
            window.close();
        } catch { status('Pairing forgotten. Could not clear the saved relay pass.'); }
    };
    search.hidden = false;
    status(profile.providers ? 'Ready to search online devices.' : 'Allow autofill for this browser in Mesh → Vaults.');
    function run() {
        if (signal.aborted || settings.active || activeSearch || search.hidden) return;
        activeSearch = new LoginSearch(site, profile, signal, channel, directory);
        void activeSearch.run();
    }
    search.onclick = event => {
        if (!trusted(event)) return;
        activeSearch?.retryWithoutReminder();
        run();
    };
    if (find) run();
}

// A completed request must not leave a second, inactive picker behind.
// Hold exclusivity until the window actually leaves, including during cleanup.
const pickerLifetime = new AbortController();
const stop = new AbortController();
let forgetting = false;
let activeSearch: LoginSearch | undefined;
const settings = setupSettings(stop.signal, () => activeSearch?.leaveForSettings());
stop.signal.addEventListener('abort', () => {
    connection.disabled = true;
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
window.addEventListener('pagehide', () => {
    pickerLifetime.abort();
    stop.abort();
}, { once: true });
document.addEventListener('visibilitychange', () => { if (document.hidden) stop.abort(); });
cancel.onclick = event => {
    if (!trusted(event)) return;
    if (stop.signal.aborted) window.close();
    else stop.abort();
};

type CreateChannel = (site: Site, signal: AbortSignal, scope?: string) => Channel;

async function open(create: CreateChannel) {
    if (window !== top || !isSecureContext) return;
    const site = await currentSite(stop);
    stop.signal.addEventListener('abort', () => {
        if (!forgetting && !pickerLifetime.signal.aborted) window.close();
    }, { once: true });
    await verifySite(site, stop.signal);
    if (!await claimPicker(pickerLifetime.signal)) {
        site.busy();
        return;
    }
    if (stop.signal.aborted) return;
    element('site').textContent = site.origin;
    const profile = await siteProfile(site.origin);
    await verifySite(site, stop.signal);
    const channel = create(site, stop.signal, profile?.link.clientKey);
    settings.setBusy(false);
    if (profile) {
        start(site, profile, stop.signal, channel, true);
        return;
    }
    pair.hidden = false;
    status('Pair this browser once for HTTPS sites. Only matching accounts from allowed vaults will appear. Each fill needs approval.');
    pair.onclick = event => {
        if (trusted(event) && !pair.hidden && !settings.active && !stop.signal.aborted) void enroll(site, stop.signal, channel);
    };
}

export function mountPopup(create: CreateChannel) {
    void open(create).catch(() => {
        stop.abort();
        element('site').textContent = 'Site unavailable';
        status('Open this window from the KeeWebX icon. Some sites block connections to a separate window.');
    });
}
