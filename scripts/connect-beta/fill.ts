import { requestDirectFill, type ClientNetwork, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { betaOrigin, fillDeadline, onDemoPage, requestDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';

const fill = document.getElementById('fill') as HTMLButtonElement;
const clear = document.getElementById('clear') as HTMLButtonElement;
const output = document.getElementById('output')!;
const refresh = document.getElementById('refresh-providers') as HTMLButtonElement;
const provider = document.getElementById('provider') as HTMLSelectElement;
const switchDevice = document.getElementById('switch-device') as HTMLDetailsElement;
const help = document.getElementById('fill-help') as HTMLDetailsElement;

interface Context {
    channel: ClientNetwork;
    profile: ConnectProfile;
    signal: AbortSignal;
    selected(): string | undefined;
    start(): void;
    filled(key: string): void;
}

// One trusted button click authorizes at most one private port exchange.
// Neither the provider key nor the requested site comes from the form script.
export const pairedStatus = 'Paired. Each fill needs vault access and approval.';

type Outcome = 'filled' | 'denied' | 'timeout' | 'interrupted' | 'form';

// A denial intentionally reveals nothing about the contents of the selected vault.
const messages: Record<Outcome, string> = {
    filled: 'Filled. Review the test login.',
    denied: 'No login shared. Check the exact URL and vault access in KeeWebX.',
    timeout: 'The request timed out. Keep the selected device open and unlocked, then try again.',
    interrupted: 'The connection to the selected device did not finish. Open KeeWebX on that device and try again.',
    form: 'The browser stopped the fill. Keep this page open and both fields empty, then try again.'
};

export class FillControl {
    private clicked?: { at: number; key: string };
    private pending?: AbortController;
    private clearTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly context: Context) {
        const { signal } = context;
        fill.addEventListener('click', event => {
            this.clicked = undefined;
            if (event.isTrusted && event.target === fill && !fill.disabled && onDemoPage() &&
                document.hasFocus() && !document.hidden && !this.pending) {
                const key = context.selected();
                if (key) this.clicked = { at: performance.now(), key };
            }
        }, { capture: true, signal });
        window.addEventListener('message', this.receive, { signal });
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
        provider.disabled = refresh.disabled = false;
        fill.disabled = !this.context.selected();
        if (!fill.disabled) output.textContent = pairedStatus;
    }

    private readonly receive = (event: MessageEvent) => {
        const clicked = this.clicked;
        if (!event.isTrusted || event.source !== window || event.origin !== betaOrigin ||
            event.data !== requestDemo || event.ports.length !== 1 || !clicked ||
            performance.now() - clicked.at > 2000 || this.pending || !onDemoPage()) return;
        this.clicked = undefined;
        const { channel, profile } = this.context;
        if (clicked.key !== this.context.selected() || refresh.disabled) return;
        this.context.start();
        const port = event.ports[0];
        const request = this.pending = new AbortController();
        const { signal } = request;
        const expires = Date.now() + fillDeadline;
        fill.disabled = clear.disabled = refresh.disabled = provider.disabled = true;
        output.textContent = 'Waiting for approval';
        const timeout = setTimeout(() => this.complete(request, 'timeout'), expires - Date.now());
        signal.addEventListener('abort', () => {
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
        const job = requestDirectFill(channel, profile, betaOrigin, signal, clicked.key);
        void job.then(result => {
            if (signal.aborted) return;
            if (Date.now() >= expires) return this.complete(request, 'timeout');
            if (!onDemoPage()) return this.complete(request, 'form');
            if (!result) return this.complete(request, 'denied');
            port.postMessage({ username: result.username, password: result.password });
            sent = true;
        }).catch(() => this.complete(request, 'interrupted'));
    };

    private complete(request: AbortController, outcome: Outcome, key?: string) {
        if (this.pending !== request || request.signal.aborted) return;
        request.abort();
        this.pending = undefined;
        const filled = outcome === 'filled';
        clear.disabled = false;
        output.textContent = messages[outcome];
        if (filled) {
            if (key) this.context.filled(key);
            this.clearTimer = setTimeout(() => this.resetFields(), 30_000);
        } else {
            if (outcome === 'denied') help.open = true;
            if (!switchDevice.hidden && (outcome === 'timeout' || outcome === 'interrupted')) {
                switchDevice.open = true;
                output.textContent += ' You can also switch devices below.';
            }
            provider.disabled = refresh.disabled = fill.disabled = false;
            output.scrollIntoView({ block: 'nearest' });
        }
    }
}
