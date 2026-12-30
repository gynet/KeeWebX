import { assertTargets, fill, targets, type Targets } from '../../autofill';
import { accepted, attach, cancel, companion, filled, liveTicket, login, pinned, ready, timeoutMs } from '../../mesh/handoff';

declare const GM_info: { injectInto?: string };
declare const GM: {
    setValue(key: string, value: unknown): Promise<void>;
    getValue(key: string): Promise<unknown>;
    deleteValue(key: string): Promise<void>;
};

// Only an expiring, single-request rendezvous ticket crosses GM storage.
// A login page has the same postMessage origin as its userscript. Never
// authenticate it just by comparing event.origin, event.source or a URL.
const ticketKey = (id: string) => 'connect-lab-' + id;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function receiveTicket() {
    const opener = window.opener;
    if (!opener || opener.closed) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const stop = () => lifetime.abort();
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    window.addEventListener('pagehide', stop, { signal });
    window.addEventListener('popstate', stop, { signal });
    window.addEventListener('hashchange', stop, { signal });
    const current = () => !signal.aborted && location.href === companion + '/' && window.opener === opener && !opener.closed;
    let used = false;
    async function receive(event: MessageEvent) {
        if (used || !event.isTrusted || !current() || event.origin !== login || event.source !== opener ||
            event.data?.kind !== attach || Object.keys(event.data).length !== 3 || event.ports.length !== 1) return;
        const { id, proof } = event.data;
        if (typeof id !== 'string' || !idPattern.test(id) || typeof proof !== 'string' || !idPattern.test(proof)) return;
        const ticket = await GM.getValue(ticketKey(id)) as { proof?: string; until?: number } | undefined;
        if (used || !current() || !ticket || ticket.proof !== proof || !liveTicket(ticket.until)) return;
        used = true;
        await GM.deleteValue(ticketKey(id));
        if (current() && liveTicket(ticket.until)) {
            window.postMessage({ kind: accepted, origin: event.origin, until: ticket.until }, companion, [event.ports[0]]);
        }
        stop();
    }
    // A script manager may run at "idle" while the deferred companion bundle
    // is still in flight. The MessagePort is transferable only once.
    const announce = () => {
        if (!current()) return stop();
        window.addEventListener('message', event => { void receive(event).catch(stop); }, { signal });
        opener.postMessage(ready, login);
    };
    if (document.readyState === 'complete') announce();
    else window.addEventListener('load', announce, { once: true, signal });
}

function safeForm(target: Targets, user = '', password = '') {
    assertTargets(target);
    const form = target.userForm;
    if (window !== window.top || location.href !== login + '/' || !target.user || !target.password ||
        target.user.value !== user || target.password.value !== password || !form || form !== target.passwordForm ||
        form.action !== login + '/' || form.method !== 'post' || (form.target !== '' && form.target !== '_self') ||
        document.querySelector('base[target]')) throw Error('Login form changed');
    // A submitter can override the form even outside it via form="...".
    // HTMLFormElement.elements notably omits input[type=image].
    for (const control of document.querySelectorAll('[formaction],[formmethod],[formtarget],[formenctype]')) {
        if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && control.form === form) {
            throw Error('Submit destination changed');
        }
    }
}

type Controls = { button: HTMLButtonElement; status: HTMLElement };
const changed = 'Check the login form. Use an empty username and password and stay on this page.';
const ended = 'Request ended. Check pairing and approval, then try again.';

class FillAttempt {
    private readonly started = Date.now();
    private readonly deadline = this.started + timeoutMs;
    private readonly maxTime = performance.now() + timeoutMs;
    private readonly channel = new MessageChannel();
    private readonly id = crypto.randomUUID();
    private readonly proof = crypto.randomUUID();
    private readonly lifetime = new AbortController();
    private readonly timer = setTimeout(() => this.finish('Request expired. Try again.'), timeoutMs);
    private readonly monitor = setInterval(() => {
        if (!this.popup || this.popup.closed) this.finish('The approval window closed.');
    }, 500);
    private readonly observer = new MutationObserver(() => {
        try { this.check(); } catch { this.finish(changed); }
    });
    private popup: Window | null = null;
    private sent = false;

    constructor(
        private readonly target: Targets,
        private readonly controls: Controls,
        private readonly complete: () => void
    ) {}

    async start() {
        const { signal } = this.lifetime;
        try {
            safeForm(this.target);
            this.controls.button.textContent = 'Cancel request';
            this.controls.status.textContent = 'Waiting for approval. Keep the login form empty.';
            window.addEventListener('pagehide', this.cancel, { signal });
            window.addEventListener('popstate', this.cancel, { signal });
            window.addEventListener('hashchange', this.cancel, { signal });
            window.addEventListener('input', event => {
                if (event.isTrusted && (event.target === this.target.user || event.target === this.target.password)) {
                    this.finish(changed);
                }
            }, { capture: true, signal });
            window.addEventListener('message', event => {
                if (event.isTrusted && !this.sent && event.origin === companion && event.source === this.popup &&
                    event.data === ready && !event.ports.length) {
                    this.sent = true;
                    try {
                        this.check();
                        this.popup!.postMessage({ kind: attach, id: this.id, proof: this.proof }, companion, [this.channel.port2]);
                    } catch { this.finish(ended); }
                }
            }, { signal });
            this.observer.observe(document, { subtree: true, childList: true, attributes: true });
            this.channel.port1.onmessage = event => this.apply(event.data);
            this.channel.port1.onmessageerror = () => this.finish(ended);
            // Preserve the gesture. Persist the ticket before the popup's
            // userscript starts with a snapshot of the manager's store.
            this.popup = window.open('about:blank', '_blank');
            if (!this.popup) return this.finish('Allow the KeeWebX popup, then try again.');
            this.check();
            await GM.setValue(ticketKey(this.id), { proof: this.proof, until: this.deadline });
            if (signal.aborted) {
                await GM.deleteValue(ticketKey(this.id));
                return;
            }
            this.check();
            this.popup.location.replace(companion + '/');
        } catch { this.finish(ended); }
    }

    readonly cancel = () => this.finish('Request cancelled.', 'cancelled');

    private check(user = '', password = '') {
        if (this.lifetime.signal.aborted || Date.now() < this.started || Date.now() >= this.deadline ||
            performance.now() >= this.maxTime || !this.popup || this.popup.closed || !this.controls.button.isConnected) {
            throw Error('Expired request');
        }
        safeForm(this.target, user, password);
    }

    private apply(data: unknown) {
        const result = data as { username?: unknown; password?: unknown } | null;
        if (!this.sent || !result || typeof result.username !== 'string' || typeof result.password !== 'string' ||
            result.username.length > 2048 || !result.password.length || result.password.length > 8192 ||
            /[\r\n]/.test(result.username) || /[\r\n]/.test(result.password) ||
            Object.keys(result).length !== 2) return this.finish(ended);
        let writes = 0;
        try {
            const user = result.username;
            fill(this.target, { user, password: result.password }, () => {
                // Input/change handlers can synchronously change the account,
                // action, target, submitter or either field between writes.
                this.check(writes === 0 ? '' : user);
                writes++;
            });
            this.check(user, result.password);
            this.finish('Check the login details. KeeWebX has not submitted the form.', 'filled');
        } catch {
            // Undo only our unchanged writes. Never clear a replacement
            // field or an account the user or site has since entered.
            const { user, password } = this.target;
            if (writes === 2 && password?.value === result.password) password.value = '';
            if (writes && user?.value === result.username) user.value = '';
            this.finish(changed);
        }
    }

    private finish(message: string, outcome: 'failed' | 'filled' | 'cancelled' = 'failed') {
        if (this.lifetime.signal.aborted) return;
        this.lifetime.abort();
        clearTimeout(this.timer);
        clearInterval(this.monitor);
        this.observer.disconnect();
        this.channel.port1.postMessage(outcome === 'filled' ? filled : cancel);
        this.channel.port1.close();
        this.channel.port2.close();
        // A manager may also throw before returning a promise on permission loss.
        void Promise.resolve().then(() => GM.deleteValue(ticketKey(this.id))).catch(() => {});
        this.controls.button.textContent = outcome === 'filled' ? 'Filled · Review before signing in' :
            outcome === 'cancelled' ? 'Cancelled · Try again' : 'Not filled · Try again';
        this.controls.button.disabled = outcome === 'filled';
        this.controls.status.textContent = message;
        this.complete();
    }
}

function install() {
    // Only support a manager reporting content-world execution. Metadata is
    // an additional guard, never evidence against a compromised manager.
    if (!pinned || window !== window.top || !window.isSecureContext || typeof GM_info === 'undefined' ||
        GM_info.injectInto !== 'content' || typeof GM === 'undefined' ||
        typeof GM.getValue !== 'function' || typeof GM.setValue !== 'function' || typeof GM.deleteValue !== 'function') return;
    if (location.href === companion + '/') return receiveTicket();
    if (location.href !== login + '/') return;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Fill with KeeWebX (Beta)';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    // The page can change button.disabled, so keep the in-flight guard private.
    let pending: FillAttempt | undefined;
    button.addEventListener('click', event => {
        event.preventDefault();
        if (!event.isTrusted || event.target !== button || !button.isConnected || button.disabled) return;
        if (pending) return pending.cancel();
        if (location.href !== login + '/') return;
        try {
            const target = targets();
            safeForm(target);
            pending = new FillAttempt(target, { button, status }, () => { pending = undefined; });
            void pending.start();
        } catch {
            button.textContent = 'Not filled · Try again';
            status.textContent = changed;
        }
    });
    document.body.append(button, status);
}
install();
