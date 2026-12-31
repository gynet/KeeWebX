import { isConnectOwnerInvitation, joinConnect, receiveClientGrant, requestMemberFill,
    type ClientNetwork } from '../../shared/connect/src/mesh/client';
import { betaOrigin, fillDeadline, onDemoPage, requestDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import { readCamera } from '../../shared/p2p/src/camera';

declare const __CONNECT_STUN__: string[];

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const output = element('output');
const invitation = element('invitation') as HTMLTextAreaElement;
const qr = element('browser-qr') as HTMLImageElement;
const fill = button('fill');

// The installer hides the notice at document-idle. This controls the UI only.
// Pairing, authorization and a trusted click are still required for a fill.
class UserscriptSetup {
    private readonly notice = element('missing');
    private readonly lifetime = new AbortController();
    private readonly observer: MutationObserver;
    private readonly prompt: ReturnType<typeof setTimeout>;
    private retry?: ReturnType<typeof setTimeout>;
    private installing = false;

    constructor(parent: AbortSignal) {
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
        element('pair').hidden = button('reset').hidden = false;
        output.textContent = 'Pair this browser';
    };
}

// No durable profile on the shared App origin. The pairing key lives only in
// this tab until one request, expiry, navigation or cancellation.
class Demo {
    private readonly lifetime = new AbortController();
    private timer?: ReturnType<typeof setTimeout>;
    private camera?: AbortController;
    private port?: MessagePort;
    private readonly signal = this.lifetime.signal;

    constructor(private readonly client: ClientNetwork) {
        // Keep clearing fields on navigation even after a successful fill ends the session.
        for (const name of ['pagehide', 'popstate', 'hashchange']) {
            window.addEventListener(name, () => this.clear(), { once: true });
        }
        document.querySelector('form')!.onsubmit = event => event.preventDefault();
        button('reset').onclick = event => {
            if (!event.isTrusted) return;
            this.clear();
            location.reload();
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
        new UserscriptSetup(this.signal);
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
                if (isConnectOwnerInvitation(candidate)) return true;
                output.textContent = 'Scan a valid Connect invitation from the owner.';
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
        this.port?.postMessage(null);
        this.port?.close();
        this.port = undefined;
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

    private readonly compare = (code: string, active: AbortSignal) => new Promise<boolean>(resolve => {
        const signal = AbortSignal.any([this.signal, active]);
        const complete = (ok: boolean) => {
            signal.removeEventListener('abort', deny);
            button('matches').onclick = button('reject').onclick = null;
            document.querySelector('code')!.textContent = '';
            element('compare').hidden = true;
            resolve(ok && !signal.aborted);
        };
        const deny = () => complete(false);
        if (signal.aborted) return deny();
        this.hideRequest();
        output.textContent = 'Compare both codes';
        document.querySelector('code')!.textContent = code;
        element('compare').hidden = false;
        button('matches').onclick = e => { if (this.liveClick(e)) complete(true); };
        button('reject').onclick = deny;
        signal.addEventListener('abort', deny, { once: true });
    });

    private async pair(mode: 'show-qr' | 'scan-qr' | 'join') {
        if (mode === 'join' && !invitation.value.trim()) return invitation.focus();
        element('pair').hidden = true;
        const signal = this.signal;
        try {
            const pasted = invitation.value.trim();
            invitation.value = '';
            const token = mode === 'scan-qr' ? await this.scanOwner() : pasted;
            if (token === undefined) {
                if (!signal.aborted) element('pair').hidden = false;
                return;
            }
            signal.throwIfAborted();
            output.textContent = 'Pairing';
            const profile = await joinConnect({ ...this.client, origin: betaOrigin, signal, confirm: this.compare,
                ...(mode === 'show-qr' ? {
                    showRequest(text: string) {
                        signal.throwIfAborted();
                        qr.src = invitationImage(text);
                        element('scan').hidden = qr.hidden = false;
                        output.textContent = 'Waiting for a scan';
                    }
                } : { invitation: token }) });
            signal.throwIfAborted();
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
            // The trusted click and the script's private port are both required.
            // No username, password or key is sent to a global event listener.
            let clicked = 0;
            fill.addEventListener('click', event => {
                if (this.liveClick(event) && event.target === fill && !fill.disabled) clicked = performance.now();
            }, { capture: true, signal });
            window.addEventListener('message', event => {
                if (!event.isTrusted || event.source !== window || event.origin !== betaOrigin ||
                    event.data !== requestDemo || event.ports.length !== 1 || !clicked ||
                    performance.now() - clicked > 2000 || this.port || !onDemoPage()) return;
                clicked = 0;
                const port = this.port = event.ports[0];
                fill.disabled = true;
                output.textContent = 'Waiting for Member approval';
                clearTimeout(this.timer);
                this.timer = setTimeout(() => this.end('Request expired. Reset to pair again.'),
                    Math.min(fillDeadline, grant.expires - Date.now()));
                let sent = false;
                port.onmessage = ({ data }) => this.end(sent && data === true ?
                    'Filled. Review the test login.' : 'Not filled. Reset to try again.');
                port.onmessageerror = () => this.end('Request ended.');
                void requestMemberFill(this.client, profile, grant, betaOrigin, signal).then(entry => {
                    if (!entry || !onDemoPage() || signal.aborted || Date.now() >= grant.expires) {
                        return this.end('Not filled. Reset to try again.');
                    }
                    port.postMessage({ username: entry.username, password: entry.password });
                    sent = true;
                }).catch(() => this.end('Not filled. Reset to try again.'));
            }, { signal });
        } catch { this.end('Pairing or authorization ended. Reset to try again.'); }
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
