import { requestDirectFill, requestMemberFill, type ClientNetwork, type ConnectProfile, type FillGrant }
    from '../../shared/connect/src/mesh/client';
import { betaOrigin, fillDeadline, onDemoPage, requestDemo } from '../../extensions/connect/client/userscript/mesh/demo-contract';

const fill = document.getElementById('fill') as HTMLButtonElement;
const clear = document.getElementById('clear') as HTMLButtonElement;
const output = document.getElementById('output')!;
const refresh = document.getElementById('refresh-providers') as HTMLButtonElement;
const provider = document.getElementById('provider') as HTMLSelectElement;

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
        const timeout = setTimeout(() => this.complete(request, false), expires - Date.now());
        signal.addEventListener('abort', () => {
            clearTimeout(timeout);
            port.onmessage = port.onmessageerror = null;
            port.postMessage(null);
            port.close();
        }, { once: true });
        let sent = false;
        port.onmessage = ({ data }) => this.complete(request, sent && data === true);
        port.onmessageerror = () => this.complete(request, false);
        const job = grant
            ? requestMemberFill(channel, profile, grant, betaOrigin, signal)
            : requestDirectFill(channel, profile, betaOrigin, signal, clicked.key);
        void job.then(result => {
            if (!result || !onDemoPage() || signal.aborted || Date.now() >= expires) {
                return this.complete(request, false);
            }
            port.postMessage({ username: result.username, password: result.password });
            sent = true;
        }).catch(() => this.complete(request, false));
    };

    private complete(request: AbortController, filled: boolean) {
        if (this.pending !== request || request.signal.aborted) return;
        request.abort();
        this.pending = undefined;
        const success = 'Filled. Review the test login.';
        if (this.context.grant) {
            this.context.end(filled ? success : 'Not filled. Reset to try again.');
            return;
        }
        clear.disabled = false;
        if (filled) {
            output.textContent = success;
            this.clearTimer = setTimeout(() => this.resetFields(), 30_000);
        } else {
            output.textContent = 'Not filled. Check the selected device and try again.';
            provider.disabled = refresh.disabled = fill.disabled = false;
        }
    }
}
