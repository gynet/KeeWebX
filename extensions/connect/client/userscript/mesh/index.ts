import { assertTargets, fill, targets, type Targets } from '../../autofill';
import { accepted, attach, cancel, companion, login, ready, timeoutMs } from '../../mesh/handoff';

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
    if (!opener) return;
    let used = false;
    async function receive(event: MessageEvent) {
        if (used || event.origin !== login || event.source !== opener || event.data?.kind !== attach ||
            event.ports.length !== 1 || location.href !== companion + '/') return;
        const { id, proof } = event.data;
        if (typeof id !== 'string' || !idPattern.test(id) || typeof proof !== 'string' || !idPattern.test(proof)) return;
        const ticket = await GM.getValue(ticketKey(id)) as { proof?: string; until?: number } | undefined;
        if (used || !ticket || ticket.proof !== proof || typeof ticket.until !== 'number' ||
            ticket.until <= Date.now() || ticket.until > Date.now() + timeoutMs) return;
        used = true;
        await GM.deleteValue(ticketKey(id));
        if (location.href === companion + '/' && window.opener === opener && Date.now() < ticket.until) {
            window.postMessage({ kind: accepted, origin: event.origin, until: ticket.until }, companion, [event.ports[0]]);
        }
    }
    window.addEventListener('message', event => { void receive(event).catch(() => {}); });
    opener.postMessage(ready, login);
}

function safeForm(target: Targets) {
    assertTargets(target);
    const form = target.userForm;
    if (!target.user || !target.password || !form || form !== target.passwordForm ||
        new URL(form.action, location.href).origin !== login || form.method !== 'post' ||
        target.password.value || target.user.ownerDocument !== document || window !== window.top) {
        throw Error('Login form changed');
    }
}

class FillAttempt {
    private readonly started = Date.now();
    private readonly deadline = this.started + timeoutMs;
    private readonly maxTime = performance.now() + timeoutMs;
    private readonly channel = new MessageChannel();
    private readonly id = crypto.randomUUID();
    private readonly proof = crypto.randomUUID();
    private readonly lifetime = new AbortController();
    private readonly timer = setTimeout(() => this.finish(false), timeoutMs);
    private readonly observer = new MutationObserver(() => {
        try { safeForm(this.target); } catch { this.finish(false); }
    });
    private popup: Window | null = null;
    private sent = false;

    constructor(
        private readonly target: Targets,
        private readonly button: HTMLButtonElement,
        private readonly complete: () => void
    ) {}

    async start() {
        const { signal } = this.lifetime;
        try {
            safeForm(this.target);
            this.button.disabled = true;
            this.button.textContent = 'Waiting for approval';
            window.addEventListener('pagehide', () => this.finish(false), { signal });
            window.addEventListener('message', event => {
                if (!this.sent && event.origin === companion && event.source === this.popup && event.data === ready) {
                    this.sent = true;
                    try {
                        this.check();
                        this.popup!.postMessage({ kind: attach, id: this.id, proof: this.proof }, companion, [this.channel.port2]);
                    } catch { this.finish(false); }
                }
            }, { signal });
            this.observer.observe(document, { subtree: true, childList: true, attributes: true });
            this.channel.port1.onmessage = event => this.apply(event.data);
            this.channel.port1.onmessageerror = () => this.finish(false);
            // Keep the user gesture for opening the popup. Persist the ticket
            // before its userscript starts with a snapshot of the GM store.
            this.popup = window.open('about:blank', '_blank');
            this.check();
            await GM.setValue(ticketKey(this.id), { proof: this.proof, until: this.deadline });
            if (signal.aborted) {
                await GM.deleteValue(ticketKey(this.id));
                return;
            }
            this.check();
            this.popup!.location.replace(companion + '/');
        } catch { this.finish(false); }
    }

    private check() {
        if (this.lifetime.signal.aborted || Date.now() < this.started || Date.now() >= this.deadline ||
            performance.now() >= this.maxTime || !this.popup || this.popup.closed) {
            throw Error('Expired request');
        }
        safeForm(this.target);
    }

    private apply(data: unknown) {
        try {
            this.check();
            const result = data as { username?: unknown; password?: unknown } | null;
            if (!this.sent || !result || typeof result.username !== 'string' || typeof result.password !== 'string' ||
                Object.keys(result).length !== 2 || this.target.user!.value) return this.finish(false);
            const user = result.username;
            let expected = '';
            fill(this.target, { user, password: result.password }, () => {
                this.check();
                // The page can change the account synchronously during input.
                if (this.target.user!.value !== expected) throw Error('Account changed');
                expected = user;
            });
            this.finish(true);
        } catch { this.finish(false); }
    }

    private finish(filled: boolean) {
        if (this.lifetime.signal.aborted) return;
        this.lifetime.abort();
        clearTimeout(this.timer);
        this.observer.disconnect();
        if (!filled) this.channel.port1.postMessage(cancel);
        this.channel.port1.close();
        this.channel.port2.close();
        // A manager may also throw before returning a promise on permission loss.
        void Promise.resolve().then(() => GM.deleteValue(ticketKey(this.id))).catch(() => {});
        this.button.textContent = filled ? 'Demo filled' : 'Not filled';
        this.button.disabled = filled;
        this.complete();
    }
}

function install() {
    // This lab supports only a manager reporting content-world execution.
    // Metadata is an additional guard, never evidence against a compromised manager.
    if (window !== window.top || !window.isSecureContext || typeof GM_info === 'undefined' ||
        GM_info.injectInto !== 'content' || typeof GM === 'undefined' ||
        typeof GM.getValue !== 'function' || typeof GM.setValue !== 'function' || typeof GM.deleteValue !== 'function') return;
    if (location.href === companion + '/') return receiveTicket();
    if (location.href !== login + '/') return;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Fill with KeeWebX Demo';
    // The page can change button.disabled, so keep the in-flight guard private.
    let pending = false;
    button.addEventListener('click', event => {
        if (!event.isTrusted || pending || button.disabled || location.href !== login + '/') return;
        try {
            const attempt = new FillAttempt(targets(), button, () => { pending = false; });
            pending = true;
            void attempt.start();
        } catch { button.textContent = 'Not filled'; }
    });
    document.body.append(button);
}
install();
