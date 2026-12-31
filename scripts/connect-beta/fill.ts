import { requestDirectFill, requestMemberFill, type ClientNetwork, type ConnectProfile, type FillGrant }
    from '../../shared/connect/src/mesh/client';
import { betaOrigin, fillDeadline, onDemoPage, requestDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';

const fill = document.getElementById('fill') as HTMLButtonElement;
const clear = document.getElementById('clear') as HTMLButtonElement;
const output = document.getElementById('output')!;
const refresh = document.getElementById('refresh-providers') as HTMLButtonElement;
const provider = document.getElementById('provider') as HTMLSelectElement;
const help = document.getElementById('fill-help') as HTMLDetailsElement;

interface Context {
    channel: ClientNetwork;
    profile: ConnectProfile;
    signal: AbortSignal;
    grant?: FillGrant;
    selected(): string | undefined;
    end(message: string): void;
}

// One trusted button click authorizes at most one private port exchange.
// Neither the provider key nor the requested site comes from the form script.
export const pairedStatus = 'Paired. Each fill needs vault access and approval.';

type Outcome = 'filled' | 'denied' | 'timeout' | 'interrupted' | 'form';

// A denial intentionally reveals nothing about the contents of the selected vault.
const messages: Record<Outcome, string> = {
    filled: 'Filled. Review the test login.',
    denied: 'Not filled. The selected device did not approve this request.',
    timeout: 'The request timed out. Keep the selected device open and unlocked, then try again.',
    interrupted: 'The connection to the selected device did not finish. Open KeeWebX on that device and try again.',
    form: 'The browser stopped the fill. Keep this page open and both fields empty, then try again.'
};

export class FillControl {
    private clicked?: { at: number; key?: string };
    private pending?: AbortController;
    private clearTimer?: ReturnType<typeof setTimeout>;

    constructor(private readonly context: Context) {
        const { signal, grant } = context;
        fill.addEventListener('click', event => {
            this.clicked = undefined;
            if (event.isTrusted && event.target === fill && !fill.disabled && onDemoPage() &&
                document.hasFocus() && !document.hidden && !this.pending) {
                const key = context.selected();
                if (grant || key) this.clicked = { at: performance.now(), key };
            }
        }, { capture: true, signal });
        window.addEventListener('message', this.receive, { signal });
        if (!grant) {
            clear.hidden = false;
            document.getElementById('clear-hint')!.hidden = false;
            clear.addEventListener('click', event => {
                if (event.isTrusted && !this.pending && onDemoPage()) this.resetFields();
            }, { signal });
        }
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
        const { channel, profile, grant } = this.context;
        if (!grant && (!clicked.key || clicked.key !== this.context.selected() || refresh.disabled)) return;
        const port = event.ports[0];
        const request = this.pending = new AbortController();
        const { signal } = request;
        const expires = Math.min(grant?.expires ?? Infinity, Date.now() + fillDeadline);
        fill.disabled = clear.disabled = refresh.disabled = provider.disabled = true;
        output.textContent = grant ? 'Waiting for Member approval' : 'Waiting for approval';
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
            if (sent && data === true) return this.complete(request, 'filled');
            this.complete(request, performance.now() - clicked.at >= fillDeadline ? 'timeout' : 'form');
        };
        port.onmessageerror = () => this.complete(request, 'form');
        const job = grant
            ? requestMemberFill(channel, profile, grant, betaOrigin, signal)
            : requestDirectFill(channel, profile, betaOrigin, signal, clicked.key);
        void job.then(result => {
            if (signal.aborted) return;
            if (Date.now() >= expires) return this.complete(request, 'timeout');
            if (!onDemoPage()) return this.complete(request, 'form');
            if (!result) return this.complete(request, 'denied');
            port.postMessage({ username: result.username, password: result.password });
            sent = true;
        }).catch(() => this.complete(request, 'interrupted'));
    };

    private complete(request: AbortController, outcome: Outcome) {
        if (this.pending !== request || request.signal.aborted) return;
        request.abort();
        this.pending = undefined;
        const filled = outcome === 'filled';
        if (this.context.grant) {
            this.context.end(filled ? messages.filled : 'Not filled. Reset to try again.');
            return;
        }
        clear.disabled = false;
        output.textContent = messages[outcome];
        if (filled) {
            this.clearTimer = setTimeout(() => this.resetFields(), 30_000);
        } else {
            if (outcome === 'denied') help.open = true;
            provider.disabled = refresh.disabled = fill.disabled = false;
            output.scrollIntoView({ block: 'nearest' });
        }
    }
}
