import { ConnectPairingError, joinConnect, probeDirectProvider,
    type ClientNetwork, type ConnectProfile, type ConnectOwnerReview } from '../../shared/connect/src/mesh/client';
import { betaOrigin, onDemoPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import { isTemporaryInvitation } from '../../shared/p2p/src/pairing';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import { readCamera } from '../../shared/p2p/src/browser/camera';

import { canRemember, forgetPairing, loadPairing, savePairing } from './pairing-store';
import { FillControl, pairedStatus } from './fill';
import { PairedDirectory } from '../../shared/connect/src/mesh/discovery';
import { ProviderSelection } from './provider-selection';
import { ConnectConnection, preference, relayAllowed } from './connection';
import { relayProvider } from './relay-provider';

declare const __CONNECT_STUN__: string[];

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const output = element('output');
const invitation = element('invitation') as HTMLTextAreaElement;
const qr = element('browser-qr') as HTMLImageElement;
const fill = button('fill');
const remember = element('remember') as HTMLInputElement;
const provider = element('provider') as HTMLSelectElement;
const switchDevice = element('switch-device');
const legacy = button('legacy-mode');
const refresh = button('refresh-providers');
const recovery = element('device-recovery') as HTMLDetailsElement;

function pairingHint(error: unknown, relay?: ConnectConnection) {
    const reason = error instanceof ConnectPairingError ? error.reason : undefined;
    switch (reason) {
        case 'connect-disabled':
            return 'Autofill via Mesh is off on the network owner’s device. Turn it on in Extensions → KeeWebX Connect, then scan a new code.';
        case 'different-network':
            return 'Pair with the network owner. Open Mesh → Devices → Add device on that device and try a new code.';
        case 'expired':
            return 'Pairing expired. Show a new QR code and confirm on both devices within two minutes.';
        case 'peer': case 'timeout': case 'relay':
            if (relay) return relay.enabled ?
                'Could not connect. Allow KeeWebX Relay on the owner’s device too, keep both pages open and try a new code.' :
                'Direct connection failed. Open Connection and allow KeeWebX Relay on both devices, then try a new code.';
            return 'Could not connect to the other device. Keep both pages open, check the network and try a new code.';
        case 'handshake':
            return 'Could not verify the other device. Try a new code and compare it on both screens.';
        default:
            return 'Pairing did not finish. Check the owner’s screen and Autofill via Mesh in KeeWebX Connect, then try a new code.';
    }
}

// The installer hides the notice at document-idle. This controls the UI only.
// Pairing, authorization and a trusted click are still required for a fill.
class UserscriptSetup {
    private readonly notice = element('missing');
    private readonly lifetime = new AbortController();
    private readonly observer: MutationObserver;
    private readonly prompt: ReturnType<typeof setTimeout>;
    private retry?: ReturnType<typeof setTimeout>;
    private installing = false;

    constructor(parent: AbortSignal, private readonly ready: () => void) {
        const signal = AbortSignal.any([parent, this.lifetime.signal]);
        this.observer = new MutationObserver(this.detect);
        this.observer.observe(this.notice, { attributeFilter: ['hidden', 'data-connect-blocked'] });
        this.prompt = setTimeout(this.showHelp, 600);
        signal.addEventListener('abort', () => {
            this.observer.disconnect();
            clearTimeout(this.prompt);
            clearTimeout(this.retry);
        }, { once: true });

        // Only an explicit install arms a single reload. Nothing persists across navigation.
        element('install').addEventListener('click', event => {
            if (event.isTrusted && this.active()) this.installing = true;
        }, { signal });
        button('recheck').addEventListener('click', event => {
            if (event.isTrusted) this.reload();
        }, { signal });
        // Firefox sometimes restores focus to the document alone after installation.
        document.addEventListener('focus', this.returned, { signal });
        window.addEventListener('focus', this.returned, { signal });
        document.addEventListener('visibilitychange', this.returned, { signal });
        this.detect();
    }

    private active() {
        return onDemoPage() && !document.hidden && document.hasFocus();
    }

    private readonly returned = () => {
        if (!this.installing || !this.active()) return;
        clearTimeout(this.retry);
        this.retry = setTimeout(this.reload, 300);
    };

    private readonly reload = () => {
        if (this.notice.hidden || !this.active()) return;
        this.lifetime.abort();
        location.reload();
    };

    private readonly showHelp = () => {
        const blocked = this.notice.hasAttribute('data-connect-blocked');
        element('setup').hidden = false;
        element('install-help').hidden = blocked;
        element('isolation-help').hidden = !blocked;
        output.textContent = blocked ? 'Userscript detected without content isolation' :
            'Userscript not detected in this tab';
    };

    private readonly detect = () => {
        if (!this.notice.hidden) {
            if (this.notice.hasAttribute('data-connect-blocked')) this.showHelp();
            return;
        }
        this.lifetime.abort();
        element('setup').hidden = false; // The script also uses this area for form errors.
        this.ready();
    };
}

// Direct Connect pairing is disposable unless explicitly remembered.
class Demo {
    private readonly lifetime = new AbortController();
    private camera?: AbortController;
    private remembered = false;
    private readonly providers = new ProviderSelection();
    private saving = Promise.resolve();
    private presence?: AbortController;
    private stale?: ReturnType<typeof setTimeout>;
    private readonly signal = this.lifetime.signal;

    private readonly client: ClientNetwork;
    private readonly connection?: ConnectConnection;
    private routeChanged?: () => void;

    constructor() {
        const network = { relays: defaultDiscoveryRelays(), stun: __CONNECT_STUN__ };
        if (relayProvider) {
            const settings = element('connection') as HTMLDetailsElement;
            const toggle = element('allow-relay') as HTMLInputElement;
            const connection = this.connection = new ConnectConnection(network, relayProvider, this.signal,
                text => { element('connection-status').textContent = text; });
            connection.configure(relayAllowed());
            toggle.checked = connection.enabled;
            toggle.addEventListener('change', event => {
                if (!event.isTrusted || !onDemoPage() || document.hidden || !document.hasFocus()) {
                    toggle.checked = connection.enabled;
                    return;
                }
                connection.configure(toggle.checked);
                this.routeChanged?.();
                try { localStorage.setItem(preference, String(connection.enabled)); }
                catch { element('relay-help').textContent = 'Change applies only to this tab. Allow the relay on both devices.'; }
            }, { signal: this.signal });
            window.addEventListener('storage', event => {
                if ((event.key === preference || event.key === null) && connection.enabled && !relayAllowed()) {
                    connection.configure(false);
                    toggle.checked = false;
                    this.routeChanged?.();
                }
            }, { signal: this.signal });
            settings.hidden = false;
        }
        this.client = { network, transport: temporaryBrowserTransport(this.connection?.observed) };
        // Keep clearing fields on navigation even after a successful fill ends the session.
        for (const name of ['pagehide', 'popstate', 'hashchange']) {
            window.addEventListener(name, () => this.clear(), { once: true });
        }
        document.querySelector('form')!.onsubmit = event => event.preventDefault();
        button('reset').onclick = event => {
            if (event.isTrusted && onDemoPage()) void this.reset();
        };
        remember.checked = false;
        remember.disabled = !canRemember();
        if (remember.disabled) element('storage-hint').textContent = 'Pairing storage is unavailable in this browser.';
        button('cancel-scan').onclick = () => this.camera?.abort();
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.camera?.abort();
        }, { signal: this.signal });
        for (const id of ['show-qr', 'scan-qr', 'join'] as const) {
            button(id).onclick = event => {
                if (this.liveClick(event) && !element('pair').hidden) void this.pair(id);
            };
        }
        new UserscriptSetup(this.signal, () => { void this.restore(); });
    }

    private async restore() {
        try {
            const saved = await loadPairing(this.client, this.signal);
            if (this.signal.aborted) return;
            if (saved) {
                this.markRemembered();
                this.direct(saved.profile, saved.awaitingDirectory ? undefined : saved.providers);
            } else {
                element('pair').hidden = false;
                output.textContent = 'Pair this browser';
            }
        } catch {
            if (this.signal.aborted) return;
            // A damaged pairing cannot be used or silently replaced.
            this.markRemembered();
            output.textContent = 'Could not open this pairing. Forget it to pair again.';
        }
        button('reset').hidden = false;
    }

    private markRemembered() {
        this.remembered = true;
        button('reset').textContent = 'Forget this browser';
        element('storage-status').hidden = false;
        element('storage-status').textContent = 'Pairing saved on this device. No logins are saved.';
    }

    private async reset() {
        button('reset').disabled = true;
        this.clear();
        try {
            if (this.remembered) await forgetPairing();
            location.reload();
        } catch {
            output.textContent = 'Could not forget this pairing. Close other Connect tabs and try again.';
            button('reset').disabled = false;
        }
    }

    private hideRequest() {
        qr.hidden = true;
        qr.removeAttribute('src');
        element('scan').hidden = true;
    }

    private async scanOwner() {
        const camera = this.camera = new AbortController();
        const signal = AbortSignal.any([this.signal, camera.signal]);
        const preview = element('preview') as HTMLVideoElement;
        element('camera').hidden = false;
        output.textContent = 'Scanning owner QR';
        preview.scrollIntoView({ block: 'nearest' });
        try {
            // The browser may leave its permission prompt unanswered indefinitely.
            // Restore the controls immediately. readCamera stops any late stream.
            const canceled = new Promise<undefined>(resolve => { signal.onabort = () => resolve(undefined); });
            const scan = readCamera(preview, signal, candidate => {
                if (isTemporaryInvitation(candidate)) return true;
                output.textContent = 'Scan the QR code under Add device on the network owner’s device.';
                return false;
            });
            const text = await Promise.race([scan, canceled]);
            if (!signal.aborted && onDemoPage() && !document.hidden) return text;
        } catch (error) {
            if (!signal.aborted && error instanceof DOMException && error.name === 'NotAllowedError') {
                output.textContent = 'Camera access denied. Allow camera access in Firefox or choose Show QR code.';
            } else if (!signal.aborted) {
                output.textContent = error instanceof Error && error.message === 'qr' ?
                    'Scan timed out. Try again.' : 'Camera unavailable. Allow access or choose another pairing option.';
            }
        } finally {
            signal.onabort = null;
            this.camera = undefined;
            element('camera').hidden = true;
        }
        if (camera.signal.aborted && !this.signal.aborted) output.textContent = 'Scan canceled';
    }

    private liveClick(event: MouseEvent) {
        return event.isTrusted && onDemoPage() && !this.signal.aborted && !document.hidden && document.hasFocus();
    }

    private end(message: string) {
        if (this.signal.aborted) return;
        this.lifetime.abort();
        this.hideRequest();
        fill.disabled = true;
        element('compare').hidden = true;
        document.querySelector('code')!.textContent = '';
        output.textContent = message;
    }

    private clear() {
        this.end('Session ended');
        invitation.value = '';
        for (const input of document.querySelectorAll('input')) input.value = '';
    }

    private readonly compare = (code: string, active: AbortSignal, owner?: ConnectOwnerReview) => new Promise<boolean>(resolve => {
        const details = element('owner-details');
        const signal = AbortSignal.any([this.signal, active]);
        const complete = (ok: boolean) => {
            signal.removeEventListener('abort', deny);
            button('matches').onclick = button('reject').onclick = null;
            document.querySelector('code')!.textContent = '';
            details.textContent = '';
            details.hidden = true;
            element('compare').hidden = true;
            resolve(ok && !signal.aborted);
        };
        const deny = () => complete(false);
        if (signal.aborted || !owner) return deny();
        this.hideRequest();
        details.hidden = false;
        details.textContent = 'Network owner · ' + owner.name + ' · ' + owner.key.slice(-10);
        output.textContent = 'Compare both codes';
        document.querySelector('code')!.textContent = code;
        element('compare').hidden = false;
        button('matches').onclick = e => { if (this.liveClick(e)) complete(true); };
        button('reject').onclick = () => {
            this.declined = true;
            deny();
        };
        signal.addEventListener('abort', deny, { once: true });
    });

    private declined = false;

    private async pair(mode: 'show-qr' | 'scan-qr' | 'join') {
        if (mode === 'join' && !invitation.value.trim()) return invitation.focus();
        button('reset').hidden = false;
        element('pair').hidden = true;
        const signal = this.signal;
        this.declined = false;
        let paired = false;
        try {
            const save = remember.checked && !remember.disabled;
            const pasted = invitation.value.trim();
            invitation.value = '';
            const token = mode === 'scan-qr' ? await this.scanOwner() : pasted;
            if (token === undefined) {
                if (!signal.aborted) element('pair').hidden = false;
                return;
            }
            signal.throwIfAborted();
            // Only fresh Mesh invitations establish a new direct pairing.
            if (mode !== 'show-qr' && !isTemporaryInvitation(token)) {
                output.textContent = 'Paste a fresh invitation from Add device on the network owner’s device.';
                element('pair').hidden = false;
                return;
            }
            output.textContent = 'Pairing';
            const profile = await joinConnect({ ...this.client, origin: betaOrigin, signal, confirm: this.compare,
                ...(mode === 'show-qr' ? {
                    temporary: true,
                    showRequest(text: string) {
                        signal.throwIfAborted();
                        qr.src = invitationImage(text);
                        element('scan').hidden = qr.hidden = false;
                        output.textContent = 'Waiting for a scan';
                    }
                } : { invitation: token }) });
            signal.throwIfAborted();
            paired = true;
            // Remember the authenticated pairing independently of network discovery.
            if (save) await this.persist(profile);
            if (!signal.aborted) this.direct(profile);
        } catch (error) {
            if (signal.aborted) return;
            if (paired) return this.end('Could not start this pairing. Reset to try again.');
            // joinConnect has stopped the failed session. A retry creates fresh keys
            // and a new invitation without reloading the tab or touching saved pairings.
            this.hideRequest();
            button('reset').hidden = true;
            output.textContent = this.declined ? 'Pairing canceled.' : pairingHint(error, this.connection);
            if (this.connection && !this.declined && error instanceof ConnectPairingError &&
                ['peer', 'timeout', 'relay'].includes(error.reason ?? '')) {
                (element('connection') as HTMLDetailsElement).open = true;
            }
            element('pair').hidden = false;
            output.scrollIntoView({ block: 'nearest' });
        }
    }

    private direct(profile: ConnectProfile, previous?: readonly string[]) {
        const signal = this.signal;
        const directory = new PairedDirectory(this.client, profile, previous, keys => {
            if (signal.aborted) return;
            control.devices.directoryChanged();
            this.showProviders(profile, keys);
            if (this.remembered) this.saving = this.saving.then(() => this.persist(profile, keys));
        });
        element('browser-key').textContent = 'Connect browser · ' + profile.link.clientKey.slice(-10);
        element('direct').hidden = false;
        const recheck = button('check-devices');
        legacy.addEventListener('click', event => {
            if (!this.liveClick(event) || refresh.disabled || legacy.disabled) return;
            switchDevice.hidden = !switchDevice.hidden;
            element('reachability').hidden = !switchDevice.hidden;
            legacy.textContent = switchDevice.hidden ? 'Use older fill-only access' : 'Back to account selection';
            fill.textContent = switchDevice.hidden ? 'Find logins' : 'Request one fill';
            if (switchDevice.hidden) {
                this.stopChecking();
                control.devices.check();
            } else {
                control.devices.close();
                this.checkDevices(profile);
            }
            this.showSelection(profile);
            output.textContent = pairedStatus;
        }, { signal });
        recheck.addEventListener('click', event => {
            if (this.liveClick(event) && !refresh.disabled && !recheck.disabled) this.checkDevices(profile);
        }, { signal });
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && this.providers.checking) this.stopChecking();
            if (!document.hidden && !refresh.disabled && !this.presence && this.providers.keys.length) {
                this.checkDevices(profile);
            }
        }, { signal });
        signal.addEventListener('abort', () => this.stopChecking(), { once: true });
        provider.addEventListener('change', event => {
            if (event.isTrusted && !provider.disabled && !refresh.disabled && !document.hidden && onDemoPage()) {
                this.providers.choose(provider.selectedIndex);
            }
            this.showSelection(profile);
        }, { signal });
        const control = new FillControl({ channel: this.client, profile, signal, directory,
            selected: () => provider.selectedIndex === this.providers.index ? this.providers.ready : undefined,
            start: () => {
                // Stop competing connections, but keep confirmed results until their original deadline.
                this.stopProbes();
                this.showSelection(profile);
            },
            filled: key => this.providers.filled(key) });
        this.routeChanged = () => {
            // Never carry a signed channel or a pending search across a change
            // in relay consent. Recheck readiness only, without replaying a query.
            control.devices.close();
            if (!refresh.disabled && switchDevice.hidden) control.devices.check(true);
        };
        refresh.addEventListener('click', event => {
            if (this.liveClick(event) && !refresh.disabled && !refresh.hasAttribute('aria-busy')) {
                if (switchDevice.hidden) control.devices.check(true);
                this.stopChecking();
                void this.updateDirectory(directory);
            }
        }, { signal });
        this.showProviders(profile, directory.keys, directory.confirmed);
        control.devices.check();
        void this.updateDirectory(directory);
    }

    private stopProbes() {
        this.presence?.abort();
        this.presence = undefined;
        this.providers.stopProbes();
        button('check-devices').disabled = false;
    }

    private stopChecking() {
        this.stopProbes();
        clearTimeout(this.stale);
        this.stale = undefined;
        this.providers.expire();
    }

    private checkDevices(profile: ConnectProfile) {
        this.stopChecking();
        const keys = this.providers.keys;
        if (switchDevice.hidden || !keys.length || document.hidden || this.signal.aborted) return;
        const job = this.presence = new AbortController();
        const signal = AbortSignal.any([job.signal, this.signal]);
        button('check-devices').disabled = true;
        void this.providers.check(signal, (key, active) => probeDirectProvider(this.client, profile, active, key),
            () => this.showSelection(profile), this.client.network.requestRelay ? 20_000 : 8000).then(() => {
            if (!signal.aborted) button('check-devices').disabled = false;
        });
        // Preserve the selected key, but never present a stale observation as online.
        const deadline = this.stale = setTimeout(() => {
            if (this.signal.aborted || this.stale !== deadline) return;
            this.stopChecking();
            this.showSelection(profile);
        }, 30_000);
    }

    private showSelection(profile: ConnectProfile) {
        const { keys, index } = this.providers;
        for (const [i, key] of keys.entries()) {
            const kind = key === profile.link.ownerKey ? 'Network owner' : 'Member';
            provider.options[i].text = kind + ' · ' + key.slice(-10) + ' · ' + this.providers.status(key);
        }
        provider.selectedIndex = index;
        const selected = provider.selectedOptions[0];
        element('device-hint').textContent = selected ? 'Selected device · ' + selected.text : '';
        // The pending request or filled form owns the controls until it is cleared.
        if (!refresh.disabled && !this.signal.aborted) fill.disabled = !switchDevice.hidden && !this.providers.ready;
    }

    private showProviders(profile: ConnectProfile, keys: readonly string[], confirmed = true) {
        element('directory-status').hidden = true;
        // Older fill-only requests must never use a provisional route.
        legacy.hidden = !confirmed || !keys.length;
        if (legacy.hidden && !switchDevice.hidden) {
            this.stopChecking();
            switchDevice.hidden = true;
            element('reachability').hidden = false;
            legacy.textContent = 'Use older fill-only access';
            fill.textContent = 'Find logins';
        }
        this.providers.refresh(keys, profile.link.ownerKey);
        provider.replaceChildren(...keys.map((_, i) => new Option('', String(i))));
        provider.size = Math.min(5, keys.length || 1);
        button('check-devices').hidden = !keys.length;
        this.showSelection(profile);
        recovery.open = !keys.length;
        // A signed update may arrive during a lookup. Do not hide its form,
        // start probes, change the user's selection or overwrite the picker.
        if (refresh.disabled) return;
        element('login').hidden = false;
        output.textContent = !confirmed ? 'Paired. You can search now.' :
            keys.length ? pairedStatus : 'No devices listed';
        this.checkDevices(profile);
    }

    private async persist(profile: ConnectProfile, providers?: readonly string[]) {
        if (this.signal.aborted) return;
        try {
            button('reset').disabled = true;
            await savePairing(providers ? { profile, providers } :
                { profile, providers: [], awaitingDirectory: true }, this.signal, this.remembered);
            if (!this.signal.aborted) this.markRemembered();
        } catch {
            if (this.signal.aborted) return;
            element('storage-status').hidden = false;
            element('storage-status').textContent = 'Could not save this pairing update. Changes apply only to this tab.';
        } finally { button('reset').disabled = false; }
    }

    private async updateDirectory(directory: PairedDirectory) {
        const status = element('directory-status');
        refresh.setAttribute('aria-busy', 'true');
        status.hidden = false;
        status.textContent = 'Refreshing devices… You can use Find logins now.';
        try {
            await directory.refresh(this.signal);
        } catch {
            if (this.signal.aborted) return;
            status.textContent = !directory.confirmed ? 'Device list not updated. You can search the paired device.' :
                directory.keys.length ? 'Device list not updated. You can search previously verified devices.' :
                'No verified devices. Open KeeWebX on the network owner’s device and refresh.';
            if (!directory.keys.length) recovery.open = true;
        } finally {
            refresh.removeAttribute('aria-busy');
        }
    }
}

if (onDemoPage()) {
    new Demo();
} else {
    button('show-qr').disabled = button('scan-qr').disabled = button('join').disabled = true;
    output.textContent = 'Open Connect from the Beta App in a separate tab.';
}
