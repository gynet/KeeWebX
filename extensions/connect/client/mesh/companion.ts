import { requestMeshFill, type MeshFillClient } from '@keewebx/connect-sdk/mesh/client';
import { accepted, cancel, companion, login, timeoutMs } from './handoff';

/** Runs on a dedicated trusted lab origin, never in the form page or GM store.
 * One popup owns one port and one disposable, pinned Mesh session.
 */
export function startCompanion(
    provision: (origin: string, signal: AbortSignal) => Promise<MeshFillClient>,
    report: (status: string) => void
) {
    if (location.href !== companion + '/' || window.top !== window || !window.opener) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const stop = () => lifetime.abort();
    const expiry = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', () => clearTimeout(expiry), { once: true });
    window.addEventListener('pagehide', stop, { signal });
    const receive = async (event: MessageEvent) => {
        if (event.origin !== companion || event.source !== window || event.data?.kind !== accepted ||
            event.data.origin !== login || event.ports.length !== 1) return;
        const { until, origin } = event.data;
        if (!Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + timeoutMs) return;
        window.removeEventListener('message', receive);
        const port = event.ports[0];
        const timer = setTimeout(stop, until - Date.now());
        port.onmessage = message => { if (message.data === cancel) stop(); };
        port.onmessageerror = stop;
        const current = () => !signal.aborted && Date.now() < until && location.href === companion + '/' &&
            !!window.opener && !window.opener.closed;
        try {
            report('Waiting for approval');
            const endpoint = await provision(origin, signal);
            if (endpoint.origin !== origin || !current()) throw Error('Stale site');
            const entry = await requestMeshFill({
                ...endpoint, signal, origin, current: () => current() && endpoint.current()
            });
            if (current()) port.postMessage(entry);
            report(entry ? 'Response received' : 'Denied');
        } catch {
            if (current()) port.postMessage(null);
            report('Request ended');
        } finally {
            clearTimeout(timer);
            stop();
            port.close();
        }
    };
    window.addEventListener('message', receive, { signal });
}
