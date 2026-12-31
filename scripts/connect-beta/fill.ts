import { requestDirectFill, type ClientNetwork, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import type { PairedDirectory } from '../../shared/connect/src/mesh/discovery';
import { OnlineDevices } from './online-devices';
import { expiredStatus, LoginPicker, lookupStatus, type FillStep } from './picker';
import { DemoTarget } from '../../extensions/connect/client/userscript/mesh/demo-target';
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
    directory: PairedDirectory;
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
    timeout: expiredStatus('lookup'),
    cancelled: 'Request cancelled.',
    declined: 'Request declined or no longer available. No login was shared.',
    interrupted: 'The connection to the selected device did not finish. Open KeeWebX on that device and try again.',
    form: 'The browser stopped the fill. Keep this page open and both fields empty, then try again.'
};

export class FillControl {
    readonly devices: OnlineDevices;
    private clicked?: { target: DemoTarget; key?: string };
    private readonly picker = new LoginPicker();
    private pending?: AbortController;
    private clearTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly context: Context) {
        const { signal } = context;
        this.devices = new OnlineDevices(context);
        fill.addEventListener('click', event => {
            this.clicked = undefined;
            if (event.isTrusted && event.target === fill && !fill.disabled && onDemoPage() &&
                document.hasFocus() && !document.hidden && !this.pending) {
                const key = switchDevice.hidden ? undefined : context.selected();
                if (switchDevice.hidden || key) {
                    try {
                        const target = new DemoTarget(fill);
                        this.clicked = { target, key };
                        setTimeout(() => {
                            if (this.clicked?.target === target) this.clicked = undefined;
                        }, 2000);
                    } catch { output.textContent = messages.form; }
                }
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
            this.clicked = undefined;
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
            clicked.target.remaining() < fillDeadline - 2000 || this.pending || !onDemoPage()) return;
        this.clicked = undefined;
        const { channel, profile } = this.context;
        const { target } = clicked;
        const port = event.ports[0];
        const stillSelected = () => clicked.key ? !switchDevice.hidden && clicked.key === this.context.selected() : switchDevice.hidden;
        const bound = () => {
            try { target.check(); return stillSelected(); } catch { return false; }
        };
        if (refresh.disabled || !bound()) {
            port.postMessage(null);
            port.close();
            if (!refresh.disabled) fill.disabled = false;
            return;
        }
        this.context.start();
        const request = this.pending = new AbortController();
        const { signal } = request;
        const left = target.remaining();
        const current = () => !signal.aborted && bound();
        fill.disabled = clear.disabled = refresh.disabled = provider.disabled = legacy.disabled = true;
        cancel.hidden = false;
        output.textContent = clicked.key ? 'Waiting for approval' : 'Checking your devices…';
        let step: FillStep = clicked.key ? 'approval' : 'lookup';
        const expired = () => this.complete(request, 'timeout', undefined, expiredStatus(step));
        const timeout = setTimeout(expired, left);
        signal.addEventListener('abort', () => {
            this.picker.clear();
            cancel.hidden = true;
            clearTimeout(timeout);
            port.onmessage = port.onmessageerror = null;
            port.postMessage(null);
            port.close();
        }, { once: true });
        let sent = false;
        port.onmessage = ({ data, ports, isTrusted }) => {
            // The userscript's own deadline starts at the click, before it posts this port.
            if (isTrusted && !ports.length && sent && data === true) return this.complete(request, 'filled', clicked.key);
            if (target.remaining()) this.complete(request, 'form');
            else expired();
        };
        port.onmessageerror = () => this.complete(request, 'form');
        const deliver = (result: { username: string; password: string }) => {
            if (sent || !current()) return this.complete(request, 'form');
            step = 'fill';
            port.postMessage({ username: result.username, password: result.password });
            sent = true;
        };
        const interrupted = () => {
            if (!target.remaining()) expired();
            else this.complete(request, current() ? 'interrupted' : 'form');
        };
        if (clicked.key) {
            this.devices.close();
            void requestDirectFill(channel, profile, betaOrigin, signal, clicked.key)
                .then(result => result ? deliver(result) : this.complete(request, 'denied')).catch(interrupted);
            return;
        }
        let selected = false;
        try {
            this.devices.search({
                signal, current, unavailable: interrupted,
                deliver(fields, active) {
                    active.throwIfAborted();
                    if (selected) deliver(fields);
                },
                change: (view, discovery) => {
                    if (selected || signal.aborted) return;
                    // Discovery discards a stale form with a final empty view.
                    // Its refresh promise resolves normally, so handle that view here.
                    if (!current()) return interrupted();
                    const message = lookupStatus(view);
                    output.textContent = message;
                    if (!view.checking && !view.accounts.length) {
                        this.complete(request, 'denied', undefined, message);
                        return;
                    }
                    if (!view.checking) step = 'choose';
                    this.picker.render(view, (account, row) => {
                        if (selected || !current()) return;
                        selected = true;
                        step = 'approval';
                        this.picker.clear();
                        output.textContent = 'Waiting for approval';
                        output.scrollIntoView({ block: 'nearest' });
                        void discovery.requestAccount(account, row).then(result => {
                            if (result === 'denied') this.complete(request, 'declined');
                        }).catch(interrupted);
                    }, () => {
                        if (!selected && current()) discovery.reviewAvailable(view);
                    });
                }
            });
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
