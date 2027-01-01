import { isConnectLoginSite, type MeshFillValues } from '../../shared/connect/src/mesh/client';
import { accepted, host, lifetime, popupUrl, validDeadline, type FormIssue } from '../../extensions/connect/client/userscript/mesh/site-contract';

const guidance = {
    'no-form': 'KeeWebX could not identify a single sign-in panel. Show the username, password and sign-in button together, then click the key again.',
    'form-filled': 'KeeWebX won’t overwrite existing text. Close this window, clear both fields and click the key again.',
    'form-covered': 'A field is covered or out of view. Close this window, bring both fields into view and click the key again.',
    'form-multiple': 'More than one password field found. Open a page with just one sign-in form.',
    'form-method': 'This form does not use POST. KeeWebX can only fill a POST sign-in form.',
    'form-destination': 'This form can submit elsewhere. KeeWebX only fills forms that submit to this same site and window.',
    'form-purpose': 'This form asks for a new password or a one-time code. Open the sign-in form instead.'
} satisfies Record<FormIssue, string>;

export class FormUnavailable extends Error {
    constructor(reply: unknown) {
        // Only display our own copy, even if a peer sends malformed data.
        super(typeof reply === 'string' && Object.hasOwn(guidance, reply) ?
            guidance[reply as FormIssue] : 'Could not verify the sign-in form. Reopen KeeWebX from the page.');
    }
}

export class Site {
    private readonly deadline: number;
    private pending?: (answer?: unknown) => void;
    private sent = false;
    private wakeUsed = false;
    private readonly opener = window.opener;

    constructor(readonly origin: string, private until: number, private port: MessagePort, readonly stop: AbortController, private readonly wake?: MessagePort) {
        this.deadline = performance.now() + Math.min(until - Date.now(), lifetime);
        const monitor = setInterval(() => { if (!this.current()) stop.abort(); }, 500);
        stop.signal.addEventListener('abort', () => {
            clearInterval(monitor);
            this.pending?.();
            port.postMessage('cancel');
            port.close();
            wake?.close();
        }, { once: true });
        port.onmessage = event => {
            if (!this.pending || event.data === 'cancel') stop.abort();
            else this.pending(event.data);
        };
        port.onmessageerror = () => stop.abort();
    }

    current() {
        return !this.stop.signal.aborted && window.opener === this.opener && !this.opener.closed &&
            location.href === popupUrl && validDeadline(this.until) && performance.now() < this.deadline;
    }

    busy() {
        this.port.postMessage('busy');
        this.stop.abort();
    }

    get reminderAttempted() { return this.wakeUsed; }

    get transport() {
        const port = this.wake;
        if (!port || this.wakeUsed) return;
        return (url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
            if (this.wakeUsed) return reject(Error('Unavailable'));
            if (!this.current() || document.hidden || !init.signal || init.signal.aborted) return reject(Error('Expired'));
            const authorization = new Headers(init.headers).get('authorization');
            const cancel = () => {
                port.postMessage(null);
                reject(Error('Cancelled'));
            };
            init.signal.addEventListener('abort', cancel, { once: true });
            port.onmessage = event => {
                init.signal?.removeEventListener('abort', cancel);
                if (!this.current() || document.hidden || ![201, 202, 404, 410].includes(event.data)) reject(Error('Unavailable'));
                else resolve(new Response(null, { status: event.data }));
            };
            // The adapter closes the port after one attempt, even if delivery fails.
            this.wakeUsed = true;
            port.postMessage({ url, authorization });
        });
    }

    exchange(message: 'check' | MeshFillValues, signal: AbortSignal) {
        signal.throwIfAborted();
        if (this.pending || this.sent || !this.current()) throw Error('Expired');
        this.sent = message !== 'check';
        return new Promise<void>((resolve, reject) => {
            const expire = () => this.stop.abort();
            const timeout = setTimeout(expire, 3500);
            signal.addEventListener('abort', expire, { once: true });
            this.pending = value => {
                clearTimeout(timeout);
                this.pending = undefined;
                signal.removeEventListener('abort', expire);
                if (!signal.aborted && this.current() && value === (message === 'check' ? 'ready' : 'filled')) resolve();
                else reject(new FormUnavailable(value));
            };
            this.port.postMessage(message);
        });
    }
}

export function currentSite(stop: AbortController) {
    if (window !== top || !isSecureContext || !window.opener || location.href !== popupUrl) throw Error('Invalid popup');
    return new Promise<Site>((resolve, reject) => {
        const timer = setTimeout(() => stop.abort(), 15_000);
        const cleanup = () => {
            clearTimeout(timer);
            window.removeEventListener('message', receive);
            stop.signal.removeEventListener('abort', cancel);
        };
        const cancel = () => { cleanup(); reject(Error('Missing site')); };
        function receive(event: MessageEvent) {
            if (!event.isTrusted || event.source !== window || event.origin !== host || event.data?.kind !== accepted ||
                (event.ports.length !== 1 && event.ports.length !== 2) || !validDeadline(event.data.until) || !isConnectLoginSite(event.data.origin) ||
                new URL(event.data.origin).hostname === location.hostname || location.href !== popupUrl) return;
            cleanup();
            resolve(new Site(event.data.origin, event.data.until, event.ports[0], stop, event.ports[1]));
        }
        window.addEventListener('message', receive);
        stop.signal.addEventListener('abort', cancel, { once: true });
    });
}

export async function verifySite(site: Site, signal: AbortSignal) {
    signal.throwIfAborted();
    if (document.hidden || !site.current()) throw Error('Site changed');
}

export class FormSession {
    constructor(private site: Site, readonly controller: AbortController) {}
    async check() {
        await verifySite(this.site, this.controller.signal);
        await this.site.exchange('check', this.controller.signal);
    }
    async deliver(fields: MeshFillValues, active: AbortSignal) {
        await this.check();
        active.throwIfAborted();
        this.controller.signal.throwIfAborted();
        await this.site.exchange({ username: fields.username, password: fields.password }, active);
    }
}
