import { watchManagerStorage } from './manager-events';

declare const GM: {
    getValue(key: string): Promise<unknown>;
    setValue(key: string, value: unknown): Promise<void>;
};
declare const GM_info: { scriptHandler?: string; injectInto?: string };

export type Method = 'web-tab' | 'mesh';
interface Choice {
    method: Method;
    revision: string;
}

export interface Gate {
    signal: AbortSignal;
    current(): Promise<boolean>;
}

// Never put a host, an account, or a credential in this preference. The
// existing Web Tab grants and the protected picker's pairing remain separate.
const key = 'keewebx-connect-method-v1';
const initial: Choice = { method: 'web-tab', revision: 'initial' };

export function parseChoice(value: unknown): Choice {
    if (value === undefined) return initial;
    if (value && typeof value === 'object') {
        const { method, revision } = value as Partial<Choice>;
        if ((method === 'web-tab' || method === 'mesh') && typeof revision === 'string' &&
            /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(revision)) return { method, revision };
    }
    throw Error('Invalid Connect method. Choose a connection method again.');
}

export const supportsMesh = () => typeof GM_info !== 'undefined' &&
    GM_info.scriptHandler === 'Violentmonkey' && GM_info.injectInto === 'content' &&
    /Firefox\//.test(navigator.userAgent) && isSecureContext;

export const readChoice = async () => parseChoice(await GM.getValue(key));
export const watchChoice = (changed: () => void) => watchManagerStorage([key], changed);

export async function chooseMethod(method: Method) {
    if (method !== 'web-tab' && !(method === 'mesh' && supportsMesh())) throw Error('Unsupported connection method');
    await GM.setValue(key, { method, revision: crypto.randomUUID() });
}

const same = (a: Choice, b?: Choice) => a.method === b?.method && a.revision === b.revision;

/** Only one requester may be active in a page. Even a round trip through
 * the same mode must invalidate every outstanding operation. */
export class MethodRouter {
    private generation = 0;
    private active?: { choice: Choice; controller: AbortController };

    constructor(private readonly mount: (method: Method, gate: Gate) => void,
        private readonly read = readChoice) {}

    stop() {
        ++this.generation;
        const old = this.active;
        this.active = undefined;
        old?.controller.abort();
    }

    async refresh() {
        let generation = ++this.generation;
        try {
            const choice = await this.read();
            if (generation !== this.generation || same(choice, this.active?.choice)) return;
            this.stop();
            generation = this.generation;
            const controller = new AbortController();
            const { signal } = controller;
            this.active = { choice, controller };
            this.mount(choice.method, {
                signal,
                current: async () => {
                    if (signal.aborted) return false;
                    try {
                        if (same(choice, await this.read()) && !signal.aborted) return true;
                    } catch { /* Unavailable storage cannot authorize either route. */ }
                    if (!signal.aborted) this.stop();
                    return false;
                }
            });
        } catch (error) {
            if (this.generation === generation) this.stop();
            throw error;
        }
    }
}

export function followMethod(mount: (method: Method, gate: Gate) => void) {
    const router = new MethodRouter(mount);
    let suspended = false;
    const refresh = () => !suspended && void router.refresh().catch(() => console.warn('KeeWebX Connect settings unavailable.'));
    const stop = watchChoice(() => {
        // The notification can only cancel. The next method comes from GM.
        router.stop();
        refresh();
    });
    window.addEventListener('focus', refresh);
    const resume = () => { suspended = false; refresh(); };
    window.addEventListener('pageshow', resume);
    window.addEventListener('pagehide', event => {
        suspended = true;
        router.stop();
        if (!event.persisted) {
            stop();
            window.removeEventListener('focus', refresh);
            window.removeEventListener('pageshow', resume);
        }
    });
    refresh();
}
