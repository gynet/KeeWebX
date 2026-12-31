import { requestDirectFill, type ClientNetwork, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { LoginPicker, lookupStatus } from './picker';
import { betaOrigin, fillDeadline, onDemoPage, requestDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';

const fill = document.getElementById('fill') as HTMLButtonElement;
const clear = document.getElementById('clear') as HTMLButtonElement;
const output = document.getElementById('output')!;
const refresh = document.getElementById('refresh-providers') as HTMLButtonElement;
const provider = document.getElementById('provider') as HTMLSelectElement;
const switchDevice = document.getElementById('switch-device')!;
const legacy = document.getElementById('legacy-mode') as HTMLButtonElement;
const cancel = document.getElementById('cancel-fill') as HTMLButtonElement;
const help = document.getElementById('fill-help') as HTMLDetailsElement;

interface Context {
    channel: ClientNetwork;
    profile: ConnectProfile;
    signal: AbortSignal;
    selected(): string | undefined;
    providers(): readonly string[];
    start(): void;
    filled(key: string): void;
}

// One trusted button click authorizes at most one private port exchange.
// Neither the provider key nor the requested site comes from the form script.
export const pairedStatus = 'Paired. Each fill needs vault access and approval.';

type Outcome = 'filled' | 'denied' | 'timeout' | 'interrupted' | 'form' | 'cancelled' | 'declined';

// A denial intentionally reveals nothing about the contents of the selected vault.
const messages: Record<Outcome, string> = {
    filled: 'Filled. Review the test login.',
    denied: 'No login shared. Check the exact URL and vault access in KeeWebX.',
    timeout: 'Request expired. Find logins again with KeeWebX open and unlocked.',
    cancelled: 'Request cancelled.',
    declined: 'Request declined or no longer available. No login was shared.',
    interrupted: 'The connection to the selected device did not finish. Open KeeWebX on that device and try again.',
    form: 'The browser stopped the fill. Keep this page open and both fields empty, then try again.'
};

export class FillControl {
    private clicked?: { at: number; key?: string };
    private readonly picker = new LoginPicker();
    private pending?: AbortController;
    private clearTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly context: Context) {
        const { signal } = context;
        fill.addEventListener('click', event => {
            this.clicked = undefined;
            if (event.isTrusted && event.target === fill && !fill.disabled && onDemoPage() &&
                document.hasFocus() && !document.hidden && !this.pending) {
                const key = switchDevice.hidden ? undefined : context.selected();
                if (switchDevice.hidden || key) this.clicked = { at: performance.now(), key };
            }
        }, { capture: true, signal });
        window.addEventListener('message', this.receive, { signal });
        cancel.addEventListener('click', event => {
            if (event.isTrusted && this.pending) this.complete(this.pending, 'cancelled');
        }, { signal });
        clear.hidden = false;
        document.getElementById('clear-hint')!.hidden = false;
        clear.addEventListener('click', event => {
            if (event.isTrusted && !this.pending && onDemoPage()) this.resetFields();
        }, { signal });
        signal.addEventListener('abort', () => {
            clearTimeout(this.clearTimer);
            this.pending?.abort();
            fill.disabled = true;
            clear.disabled = true;
        }, { once: true });
    }

    private resetFields() {
        clearTimeout(this.clearTimer);
        for (const input of document.querySelectorAll<HTMLInputElement>('form input')) input.value = '';
        document.getElementById('missing')!.hidden = true;
        this.clicked = undefined;
        provider.disabled = refresh.disabled = legacy.disabled = false;
        fill.disabled = !switchDevice.hidden && !this.context.selected();
        if (!fill.disabled) output.textContent = pairedStatus;
    }

    private readonly receive = (event: MessageEvent) => {
        const clicked = this.clicked;
        if (!event.isTrusted || event.source !== window || event.origin !== betaOrigin ||
            event.data !== requestDemo || event.ports.length !== 1 || !clicked ||
            performance.now() - clicked.at > 2000 || this.pending || !onDemoPage()) return;
        this.clicked = undefined;
        const { channel, profile } = this.context;
        if (clicked.key !== (switchDevice.hidden ? undefined : this.context.selected()) || refresh.disabled) return;
        this.context.start();
        const port = event.ports[0];
        const request = this.pending = new AbortController();
        const { signal } = request;
        const left = Math.ceil(fillDeadline - (performance.now() - clicked.at));
        const expires = Date.now() + left;
        const current = () => !signal.aborted && onDemoPage() && performance.now() - clicked.at < fillDeadline &&
            Date.now() < expires;
        fill.disabled = clear.disabled = refresh.disabled = provider.disabled = legacy.disabled = true;
        cancel.hidden = false;
        output.textContent = clicked.key ? 'Waiting for approval' : 'Checking your devices…';
        const timeout = setTimeout(() => this.complete(request, 'timeout'), left);
        signal.addEventListener('abort', () => {
            this.picker.clear();
            cancel.hidden = true;
            clearTimeout(timeout);
            port.onmessage = port.onmessageerror = null;
            port.postMessage(null);
            port.close();
        }, { once: true });
        let sent = false;
        port.onmessage = ({ data }) => {
            // The userscript's own deadline starts at the click, before it posts this port.
            if (sent && data === true) return this.complete(request, 'filled', clicked.key);
            this.complete(request, performance.now() - clicked.at >= fillDeadline ? 'timeout' : 'form');
        };
        port.onmessageerror = () => this.complete(request, 'form');
        const deliver = (result: { username: string; password: string }) => {
            if (sent || !current()) return this.complete(request, 'form');
            port.postMessage({ username: result.username, password: result.password });
            sent = true;
        };
        const interrupted = () => this.complete(request, current() ? 'interrupted' : 'timeout');
        if (clicked.key) {
            void requestDirectFill(channel, profile, betaOrigin, signal, clicked.key)
                .then(result => result ? deliver(result) : this.complete(request, 'denied')).catch(interrupted);
            return;
        }
        let selected = false;
        try {
            const discovery = new ConnectDiscovery({
                ...channel, profile, origin: betaOrigin, signal, current, lifetimeMs: left,
                providers: this.context.providers(),
                async deliver(fields, active) {
                    active.throwIfAborted();
                    if (selected) deliver(fields);
                },
                onChange: view => {
                    if (selected || !current()) return;
                    const message = lookupStatus(view);
                    output.textContent = message;
                    if (!view.checking && !view.accounts.length) {
                        this.complete(request, 'denied', undefined, message);
                        return;
                    }
                    this.picker.render(view, (account, row) => {
                        if (selected || !current()) return;
                        selected = true;
                        this.picker.clear();
                        output.textContent = 'Waiting for approval';
                        output.scrollIntoView({ block: 'nearest' });
                        void discovery.requestAccount(account, row).then(result => {
                            if (result === 'denied') this.complete(request, 'declined');
                        }).catch(interrupted);
                    });
                }
            });
            void discovery.refresh().catch(interrupted);
        } catch { interrupted(); }
    };

    private complete(request: AbortController, outcome: Outcome, key?: string, message = messages[outcome]) {
        if (this.pending !== request || request.signal.aborted) return;
        request.abort();
        this.pending = undefined;
        const filled = outcome === 'filled';
        clear.disabled = false;
        output.textContent = message;
        if (filled) {
            if (key) this.context.filled(key);
            this.clearTimer = setTimeout(() => this.resetFields(), 30_000);
        } else {
            if (outcome === 'denied' || outcome === 'declined') help.open = true;
            provider.disabled = refresh.disabled = fill.disabled = legacy.disabled = false;
            output.scrollIntoView({ block: 'nearest' });
        }
    }
}
