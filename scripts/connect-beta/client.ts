import { ConnectPairingError, isConnectOwnerInvitation, joinConnect, receiveClientGrant, receiveDirectDirectory,
    type ClientNetwork, type ConnectProfile, type ConnectOwnerReview } from '../../shared/connect/src/mesh/client';
import { betaOrigin, onDemoPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import { readCamera } from '../../shared/p2p/src/browser/camera';

import { canRemember, forgetPairing, loadPairing, savePairing } from './pairing-store';
import { FillControl, pairedStatus } from './fill';

declare const __CONNECT_STUN__: string[];

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const output = element('output');
const invitation = element('invitation') as HTMLTextAreaElement;
const qr = element('browser-qr') as HTMLImageElement;
const fill = button('fill');
const remember = element('remember') as HTMLInputElement;
const headless = element('headless') as HTMLInputElement;
const provider = element('provider') as HTMLSelectElement;
const refresh = button('refresh-providers');

function pairingHint(error: unknown) {
    const reason = error instanceof ConnectPairingError ? error.reason : undefined;
    switch (reason) {
        case 'connect-disabled':
            return 'Autofill via Mesh is off on the network owner’s device. Turn it on in Extensions → KeeWebX Connect, then scan a new code.';
        case 'different-network':
            return 'Pair with the network owner. Open Mesh → Devices → Add device on that device and try a new code.';
        case 'expired':
            return 'Pairing expired. Show a new QR code and confirm on both devices within two minutes.';
        case 'peer': case 'timeout': case 'relay':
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
// The optional Headless flow always retains its one-time grant semantics.
class Demo {
    private readonly lifetime = new AbortController();
    private timer?: ReturnType<typeof setTimeout>;
    private camera?: AbortController;
    private remembered = false;
    private providers: readonly string[] = [];
    private readonly signal = this.lifetime.signal;

    constructor(private readonly client: ClientNetwork) {
        // Keep clearing fields on navigation even after a successful fill ends the session.
        for (const name of ['pagehide', 'popstate', 'hashchange']) {
            window.addEventListener(name, () => this.clear(), { once: true });
        }
        document.querySelector('form')!.onsubmit = event => event.preventDefault();
        button('reset').onclick = event => {
            if (event.isTrusted && onDemoPage()) void this.reset();
        };
        headless.checked = remember.checked = false;
        remember.disabled = !canRemember();
        if (remember.disabled) element('storage-hint').textContent = 'Pairing storage is unavailable in this browser.';
        headless.onchange = () => {
            remember.checked = false;
            remember.disabled = headless.checked || !canRemember();
            for (const hint of document.querySelectorAll<HTMLElement>('[data-direct], [data-once]')) {
                hint.hidden = hint.hasAttribute('data-direct') === headless.checked;
            }
        };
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
                this.direct(saved.profile);
                this.showProviders(saved.profile, saved.providers);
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

    private async scanOwner(once: boolean) {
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
                if (isConnectOwnerInvitation(candidate, !once)) return true;
                output.textContent = once ? 'Scan a one-time invitation from KeeWebX Connect.' :
                    'Scan the QR code under Add device on the network owner’s device.';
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
        clearTimeout(this.timer);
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
        if (signal.aborted) return deny();
        this.hideRequest();
        details.hidden = !owner;
        if (owner) details.textContent = 'Network owner · ' + owner.name + ' · ' + owner.key.slice(-10);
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
            const once = headless.checked;
            const save = !once && remember.checked && !remember.disabled;
            const pasted = invitation.value.trim();
            invitation.value = '';
            const token = mode === 'scan-qr' ? await this.scanOwner(once) : pasted;
            if (token === undefined) {
                if (!signal.aborted) element('pair').hidden = false;
                return;
            }
            signal.throwIfAborted();
            if (mode === 'join' && !isConnectOwnerInvitation(token, !once)) {
                output.textContent = once ? 'Paste a one-time invitation from KeeWebX Connect.' :
                    'Paste an unexpired invitation from the network owner.';
                element('pair').hidden = false;
                return;
            }
            output.textContent = 'Pairing';
            const profile = await joinConnect({ ...this.client, origin: betaOrigin, signal, confirm: this.compare,
                ...(mode === 'show-qr' ? {
                    temporary: !once,
                    showRequest(text: string) {
                        signal.throwIfAborted();
                        qr.src = invitationImage(text);
                        element('scan').hidden = qr.hidden = false;
                        output.textContent = 'Waiting for a scan';
                    }
                } : { invitation: token }) });
            signal.throwIfAborted();
            paired = true;
            if (!once) {
                this.direct(profile);
                return await this.updateDirectory(profile, save);
            }
            output.textContent = 'Paired. On the Member choose Receive one request, then authorize on the owner.';
            const grant = await receiveClientGrant(this.client, profile, signal);
            signal.throwIfAborted();
            const remaining = grant.expires - Date.now();
            if (!onDemoPage() || grant.issued > Date.now() || remaining <= 0 ||
                grant.expires - grant.issued > 120_000) throw Error('Invalid lifetime');
            this.timer = setTimeout(() => this.end('Authorization expired. Reset to pair again.'), remaining);
            output.textContent = 'Ready for one fill';
            element('login').hidden = false;
            fill.disabled = false;
            new FillControl({ channel: this.client, profile, grant, signal,
                selected: () => undefined, end: message => this.end(message) });
        } catch (error) {
            if (signal.aborted) return;
            if (paired) return this.end('Authorization did not finish. Check the owner’s screen and reset to request a new authorization.');
            // joinConnect has stopped the failed session. A retry creates fresh keys
            // and a new invitation without reloading the tab or touching saved pairings.
            this.hideRequest();
            button('reset').hidden = true;
            output.textContent = this.declined ? 'Pairing canceled.' : pairingHint(error);
            element('pair').hidden = false;
            output.scrollIntoView({ block: 'nearest' });
        }
    }

    private direct(profile: ConnectProfile) {
        const signal = this.signal;
        new FillControl({ channel: this.client, profile, signal,
            selected: () => this.providers[provider.selectedIndex], end: message => this.end(message) });
        refresh.addEventListener('click', event => {
            if (this.liveClick(event) && !refresh.disabled) {
                void this.updateDirectory(profile, this.remembered || (remember.checked && !remember.disabled));
            }
        }, { signal });
    }

    private showProviders(profile: ConnectProfile, keys: readonly string[]) {
        const owner = profile.link.ownerKey;
        element('browser-key').textContent = 'Connect browser · ' + profile.link.clientKey.slice(-10);
        this.providers = keys;
        const choices = keys.map((key, index) => new Option(
            (key === owner ? 'Network Owner' : 'Member') + ' · ' + key.slice(-10), String(index)));
        provider.replaceChildren(...choices);
        provider.selectedIndex = Math.max(0, keys.indexOf(owner));
        element('provider-label').hidden = provider.hidden = keys.length < 2;
        element('device-hint').textContent = keys.length === 1 ? choices[0].text : keys.length ?
            'Choose an unlocked device. Check its key suffix in Mesh.' :
            'Ask the network owner to send the device list, then refresh devices.';
        element('direct').hidden = false;
        element('login').hidden = fill.disabled = !keys.length;
        output.textContent = keys.length ? pairedStatus : 'No devices listed';
    }

    private async updateDirectory(profile: ConnectProfile, save: boolean) {
        refresh.disabled = provider.disabled = fill.disabled = button('clear').disabled = true;
        output.textContent = 'Paired. Waiting for the device list.';
        try {
            const providers = await receiveDirectDirectory(this.client, profile, this.signal);
            this.signal.throwIfAborted();
            if (save) {
                try {
                    button('reset').disabled = true;
                    await savePairing({ profile, providers }, this.signal, this.remembered);
                    this.markRemembered();
                } catch {
                    if (this.signal.aborted) return;
                    element('storage-status').hidden = false;
                    element('storage-status').textContent = 'Could not save this pairing update. Changes apply only to this tab.';
                } finally { button('reset').disabled = false; }
            }
            if (!this.signal.aborted) this.showProviders(profile, providers);
        } catch {
            if (this.signal.aborted) return;
            this.showProviders(profile, this.providers);
            output.textContent = 'Device list unavailable. Keep the network owner online and refresh devices.';
        } finally {
            refresh.disabled = provider.disabled = button('clear').disabled = false;
        }
    }
}

if (onDemoPage()) {
    new Demo({ transport: temporaryBrowserTransport(), network: {
        relays: defaultDiscoveryRelays(), stun: __CONNECT_STUN__
    } });
} else {
    button('show-qr').disabled = button('scan-qr').disabled = button('join').disabled = true;
    output.textContent = 'Open Connect from the Beta App in a separate tab.';
}
