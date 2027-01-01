import { targets, type Targets } from '../../autofill';
import { LauncherLease } from './launcher-lease';
import { LauncherPosition } from './launcher-position';
import { SiteFormError, siteForm, writeLogin } from './safe-form';
import { host, popupUrl, lifetime, attach, accepted, ready, validDeadline, type FormIssue } from './site-contract';
import { stillSelected, type SiteGate } from './site-gate';

declare const GM_info: { injectInto?: string };
declare const GM: {
    getValue(key: string): Promise<unknown>;
    setValue(key: string, value: unknown): Promise<void>;
    deleteValue(key: string): Promise<void>;
};

const key = (id: string) => 'kwx-site-' + id;
declare const __LOGIN_ORIGINS__: readonly string[];

// Even a tab crash must not leave a browsing history or a reusable proof in GM storage.
async function binding(id: string, proof: string, site: string, until: number) {
    const input = new TextEncoder().encode(JSON.stringify([id, proof, site, until]));
    const hash = await crypto.subtle.digest('SHA-256', input);
    return btoa(String.fromCharCode(...new Uint8Array(hash)));
}
const uuid = (id: unknown): id is string => typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

type ReminderPort = (until: number, gate?: SiteGate) => MessagePort;
// A still-installed preview has its own GM storage. Its readiness announcement
// must not consume the unified script's private channel (or vice versa).
const marker = (name: string, gate?: SiteGate) => gate ? name + '/unified' : name;

// An opener's own scripts can also send postMessage. Only a matching ticket
// issued by the isolated userscript for this site may transfer the private port.
function receive(reminderPort?: ReminderPort, gate?: SiteGate) {
    const opener = window.opener;
    if (!opener || opener.closed) return;
    const stop = new AbortController();
    const { signal } = stop;
    const close = () => stop.abort();
    gate?.signal.addEventListener('abort', close, { signal });
    const timeout = setTimeout(close, 15_000);
    signal.addEventListener('abort', () => clearTimeout(timeout));
    for (const name of ['pagehide', 'popstate', 'hashchange']) window.addEventListener(name, close, { signal });
    const current = () => !signal.aborted && location.href === popupUrl && opener === window.opener && !opener.closed;
    let used = false;
    async function accept(event: MessageEvent) {
        if (used || !current() || !event.isTrusted || event.source !== opener || event.origin === host ||
            event.data?.kind !== marker(attach, gate) || event.ports.length !== 1) return;
        const { id, proof } = event.data;
        if (!uuid(id) || !uuid(proof)) return;
        const ticket = await GM.getValue(key(id)) as { digest: string; until: number; owner?: string } | undefined;
        if (!ticket || !validDeadline(ticket.until) ||
            ticket.digest !== await binding(id, proof, event.origin, ticket.until) || used || !current()) return;
        used = true;
        await GM.deleteValue(key(id));
        if (await stillSelected(gate) && current() && validDeadline(ticket.until)) {
            const release = uuid(ticket.owner) ? LauncherLease.follow(GM, ticket.owner, ticket.until) : undefined;
            const dismiss = () => {
                release?.();
                if (location.href === popupUrl && window.opener === opener) window.close();
            };
            gate?.signal.addEventListener('abort', dismiss, { once: true });
            window.addEventListener('pagehide', () => {
                gate?.signal.removeEventListener('abort', dismiss);
                release?.();
            }, { once: true });
            const ports = [event.ports[0]];
            // The optional second port stays on the trusted popup origin.
            // It is created here, never transferred from or back to the site.
            if (reminderPort && document.documentElement.dataset.kwxWake === '1') ports.push(reminderPort(ticket.until, gate));
            window.postMessage({ kind: accepted, origin: event.origin, until: ticket.until }, host, ports);
        }
        close();
    }
    const announce = () => {
        window.addEventListener('message', event => { void accept(event).catch(close); }, { signal });
        // Readiness is public. No ticket, port, site, or private information is sent here.
        if (current()) opener.postMessage(marker(ready, gate), '*');
    };
    if (document.readyState === 'complete') announce();
    else window.addEventListener('load', announce, { once: true, signal });
}

class Attempt {
    private readonly page = location.href;
    private readonly id = crypto.randomUUID();
    private readonly proof = crypto.randomUUID();
    private readonly deadline = Date.now() + lifetime;
    private readonly limit = performance.now() + lifetime;
    private readonly controller = new AbortController();
    private readonly channel = new MessageChannel();
    private popup?: Window | null;
    private sent = false;
    get closed() { return this.popup?.closed === true; }

    constructor(private readonly target: Targets | undefined, private readonly issue: FormIssue,
        private button: HTMLButtonElement, private done: (text: string) => void, private readonly gate?: SiteGate) {}

    private check = (user = '', password = '') => {
        if (!this.button.isConnected || this.controller.signal.aborted || this.gate?.signal.aborted || !validDeadline(this.deadline) ||
            performance.now() >= this.limit || !this.popup || this.popup.closed) throw Error('Request ended');
        if (location.href !== this.page) throw Error('Page changed');
        if (this.target) siteForm(this.target, this.page, user, password);
    };

    readonly cancel = () => {
        this.finish('Fill with KeeWebX');
        // Until the port is transferred there is no receiver to dismiss
        // a pending blank window or a slow-loading picker.
        if (!this.sent) this.popup?.close();
    };
    readonly dismiss = () => {
        this.finish('Fill with KeeWebX');
        this.popup?.close();
    };
    private finish(text: string, filled = false) {
        if (this.controller.signal.aborted) return;
        this.controller.abort();
        this.channel.port1.postMessage(filled ? 'filled' : 'cancel');
        this.channel.port1.close();
        this.channel.port2.close();
        void Promise.resolve().then(() => GM.deleteValue(key(this.id))).catch(() => {});
        this.done(text);
    }

    async start() {
        const { signal } = this.controller;
        try {
            for (const name of ['pagehide', 'hashchange', 'popstate']) window.addEventListener(name, this.dismiss, { signal });
            window.addEventListener('input', event => {
                if (event.isTrusted && this.target && (event.target === this.target.user || event.target === this.target.password)) this.cancel();
            }, { signal, capture: true });
            const lease = await LauncherLease.claim(GM, signal, this.deadline);
            if (!lease) return this.finish('Finish the other KeeWebX request first');
            if (!await stillSelected(this.gate) || signal.aborted || location.href !== this.page || document.hidden ||
                !this.button.isConnected) return this.cancel();
            if (this.target) siteForm(this.target, this.page);
            const timer = setInterval(() => {
                try { this.check(); } catch { this.cancel(); }
            }, 500);
            signal.addEventListener('abort', () => clearInterval(timer));
            window.addEventListener('message', async event => {
                if (this.sent || !event.isTrusted || event.source !== this.popup || event.origin !== host ||
                    event.data !== marker(ready, this.gate) || event.ports.length) return;
                try {
                    if (!await stillSelected(this.gate)) return this.dismiss();
                    if (this.sent) return;
                    this.check();
                    this.popup!.postMessage({ kind: marker(attach, this.gate), id: this.id, proof: this.proof }, host, [this.channel.port2]);
                    this.sent = true;
                } catch { this.dismiss(); }
            }, { signal });
            this.channel.port1.onmessage = async event => {
                try {
                    if (!this.sent || event.data === 'cancel') return this.cancel();
                    if (event.data === 'busy') return this.finish('Finish the other KeeWebX request first');
                    if (!await stillSelected(this.gate)) return this.dismiss();
                    this.check();
                    if (!this.target) return this.channel.port1.postMessage(this.issue);
                    if (event.data === 'check') return this.channel.port1.postMessage('ready');
                    writeLogin(this.target, event.data, this.check);
                    this.finish('Filled · Review before signing in', true);
                } catch { this.cancel(); }
            };
            this.channel.port1.onmessageerror = this.cancel;
            this.popup = window.open('about:blank', '_blank', 'popup,width=420,height=640');
            if (!this.popup) return this.finish('Allow the KeeWebX popup and try again');
            const handshake = setTimeout(() => { if (!this.sent) this.dismiss(); }, 15_000);
            signal.addEventListener('abort', () => clearTimeout(handshake), { once: true });
            this.check();
            const digest = await binding(this.id, this.proof, location.origin, this.deadline);
            this.check();
            await GM.setValue(key(this.id), { digest, until: this.deadline, owner: lease.owner });
            if (signal.aborted) return void await GM.deleteValue(key(this.id));
            if (!await lease.current() || !await stillSelected(this.gate)) return this.dismiss();
            this.check();
            this.popup.location.replace(popupUrl);
        } catch { this.dismiss(); }
    }
}

function icon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('width', '32');
    svg.setAttribute('height', '32');
    svg.style.pointerEvents = 'none';
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M24.5 10a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0M18.5 12.5 8 23m3-3 3 3M8 8l5 5m5 5 6 6');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'white');
    path.setAttribute('stroke-width', '2.8');
    path.setAttribute('stroke-linecap', 'round');
    svg.append(path);
    return svg;
}

export function install(reminderPort?: ReminderPort, gate?: SiteGate) {
    const signal = gate?.signal;
    if (signal?.aborted || window !== top || !isSecureContext || location.protocol !== 'https:' ||
        new URL(location.href).username || new URL(location.href).password || typeof GM_info === 'undefined' || GM_info.injectInto !== 'content' ||
        typeof GM === 'undefined' || typeof GM.getValue !== 'function' || typeof GM.setValue !== 'function' ||
        typeof GM.deleteValue !== 'function') return;
    if (location.href === popupUrl) return receive(reminderPort, gate);
    if (__LOGIN_ORIGINS__.length && !__LOGIN_ORIGINS__.includes(location.origin)) return;
    const labels = location.hostname.split('.');
    if (location.origin !== window.origin || location.origin.length > 160 || labels.length < 2 ||
        !/^[a-z]/.test(labels[labels.length - 1]) ||
        !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        location.hostname === new URL(host).hostname || /(^|\.)keewebx\.app$/.test(location.hostname) ||
        !document.body || !(document instanceof HTMLDocument)) return;
    const button = document.createElement('button');
    button.id = 'kwx-connect';
    button.type = 'button';
    const css = 'all:initial;position:fixed;touch-action:none;user-select:none;z-index:2147483646;display:grid;place-items:center;' +
        'color:white;background:#1453cf;border-radius:50%;cursor:pointer;' +
        'box-shadow:0 3px 12px #14264240;font:700 19px system-ui;outline-offset:3px;';
    button.style.cssText = css;
    const position = new LauncherPosition(button, GM, signal);
    const label = (text: string) => {
        button.setAttribute('aria-label', text);
        button.title = text + ' · Drag to move · Home to reset position';
    };
    button.append(icon());
    label('KeeWebX · Pair or fill');
    button.addEventListener('focus', () => { button.style.outline = '3px solid #5495ff'; }, { signal });
    button.addEventListener('blur', () => { button.style.outline = ''; }, { signal });
    let pending: Attempt | undefined;
    button.addEventListener('click', event => {
        if (signal?.aborted || !event.isTrusted || event.target !== button || !button.isConnected || document.hidden) return;
        event.preventDefault();
        if (position.suppressClick(event)) return;
        if (pending?.closed) pending.cancel();
        else if (pending) return pending.dismiss();
        let target: Targets | undefined;
        let issue: FormIssue = 'no-form';
        try {
            target = targets();
            siteForm(target, location.href);
        } catch (error) {
            // Pairing remains available. Never retarget a pending request.
            target = undefined;
            if (error instanceof SiteFormError) issue = error.issue;
        }
        label('Cancel KeeWebX request');
        button.textContent = '×';
        pending = new Attempt(target, issue, button, text => {
            pending = undefined;
            label(text);
            button.replaceChildren(icon());
        }, gate);
        void pending.start();
    }, { signal });
    if (signal) {
        // This only hides the legacy preview button. Never route a request
        // through another button or rely on page markup for authorization.
        button.dataset.kwxUnified = '1';
        const style = document.createElement('style');
        style.textContent = 'button#kwx-connect[title$=" · Drag to move · Home to reset position"]:not([data-kwx-unified]){display:none!important}';
        document.head?.append(style);
        signal.addEventListener('abort', () => {
            pending?.dismiss();
            button.remove();
            style.remove();
        }, { once: true });
    }
    document.body.append(button);
}
