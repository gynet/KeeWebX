import { joinConnect, receiveClientGrant, requestMemberFill, type ClientNetwork } from '../../shared/connect/src/mesh/client';
import { betaOrigin, fillDeadline, onDemoPage, requestDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';

const element = (id: string) => document.getElementById(id)!;
const button = (id: string) => element(id) as HTMLButtonElement;
const output = element('output');
const invitation = element('invitation') as HTMLTextAreaElement;
const fill = button('fill');

// No durable profile on the shared App origin. The pairing key lives only in
// this tab until one request, expiry, navigation or cancellation.
class Demo {
    private readonly lifetime = new AbortController();
    private timer?: ReturnType<typeof setTimeout>;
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
        button('join').onclick = event => {
            if (this.liveClick(event) && !button('join').disabled) void this.pair();
        };
    }

    private liveClick(event: MouseEvent) {
        return event.isTrusted && onDemoPage() && !this.signal.aborted && !document.hidden && document.hasFocus();
    }

    private end(message: string) {
        if (this.signal.aborted) return;
        this.lifetime.abort();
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
        output.textContent = 'Compare both codes';
        document.querySelector('code')!.textContent = code;
        element('compare').hidden = false;
        button('matches').onclick = e => { if (this.liveClick(e)) complete(true); };
        button('reject').onclick = deny;
        signal.addEventListener('abort', deny, { once: true });
    });

    private async pair() {
        if (!invitation.value.trim()) return invitation.focus();
        if (!element('missing').hidden) {
            output.textContent = 'Install the test userscript and reload before pairing.';
            return;
        }
        button('join').disabled = true;
        element('pair').hidden = true;
        output.textContent = 'Pairing';
        const signal = this.signal;
        try {
            const token = invitation.value.trim();
            invitation.value = '';
            const profile = await joinConnect({ ...this.client, origin: betaOrigin, signal,
                invitation: token, confirm: this.compare });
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
        relays: defaultDiscoveryRelays(), stun: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']
    } });
} else {
    button('join').disabled = true;
    output.textContent = 'Open Connect from the Beta App in a separate tab.';
}
