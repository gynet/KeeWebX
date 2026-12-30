import {
    requestMemberFill, requestMeshFill, type ClientNetwork, type ConnectProfile, type FillGrant, type MeshFillClient
} from '@keewebx/connect-sdk/mesh/client';
import { accepted, cancel, companion, filled, liveTicket, login, pinned, timeoutMs } from './handoff';

export type CompanionEndpoint = MeshFillClient | {
    readonly mode: 'member';
    readonly network: ClientNetwork;
    readonly profile: ConnectProfile;
    readonly grant: FillGrant;
};

// Only the trusted provisioner selects a route. A refused or unavailable
// Member must never cause a second request to the original provider.
function request(endpoint: CompanionEndpoint, origin: string, signal: AbortSignal, current: () => boolean) {
    if (!current()) throw Error('Stale site');
    if ('mode' in endpoint) {
        if (endpoint.mode !== 'member' || endpoint.profile.link.origin !== origin) throw Error('Invalid member route');
        return requestMemberFill(endpoint.network, endpoint.profile, endpoint.grant, origin, signal);
    }
    if (endpoint.origin !== origin) throw Error('Stale site');
    return requestMeshFill({ ...endpoint, signal, origin, current: () => current() && endpoint.current() });
}

/** Runs on a dedicated trusted origin, never in the form page or GM store.
 * One popup owns one port and one disposable, pinned Mesh session.
 */
export function startCompanion(
    provision: (origin: string, signal: AbortSignal) => Promise<CompanionEndpoint>,
    report: (status: string) => void
) {
    const opener = window.opener;
    if (!pinned || !window.isSecureContext || location.href !== companion + '/' ||
        window.top !== window || !opener || opener.closed) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const started = Date.now();
    let deadline = started + timeoutMs;
    let maxTime = performance.now() + timeoutMs;
    let port: MessagePort | undefined;
    let awaitingReceipt = false;
    const current = () => !signal.aborted && Date.now() >= started && Date.now() < deadline &&
        performance.now() < maxTime && location.href === companion + '/' && window.opener === opener && !opener.closed;
    const end = (status: string, notify: boolean) => {
        if (signal.aborted) return;
        lifetime.abort();
        clearTimeout(expiry);
        clearInterval(monitor);
        try {
            if (notify && !awaitingReceipt) port?.postMessage(null);
        } finally {
            port?.close();
            report(status);
        }
    };
    const stop = () => end('Request ended', true);
    const monitor = setInterval(() => { if (!current()) stop(); }, 500);
    let expiry = setTimeout(stop, timeoutMs);
    window.addEventListener('pagehide', stop, { signal });
    window.addEventListener('popstate', stop, { signal });
    window.addEventListener('hashchange', stop, { signal });
    const receive = async (event: MessageEvent) => {
        if (!event.isTrusted || port || event.origin !== companion || event.source !== window || event.data?.kind !== accepted ||
            event.data.origin !== login || event.ports.length !== 1 || Object.keys(event.data).length !== 3) return;
        const { until, origin } = event.data;
        if (!current() || !liveTicket(until)) return;
        window.removeEventListener('message', receive);
        deadline = Math.min(deadline, until);
        const remaining = deadline - Date.now();
        maxTime = Math.min(maxTime, performance.now() + remaining);
        clearTimeout(expiry);
        expiry = setTimeout(stop, remaining);
        port = event.ports[0];
        port.onmessage = message => {
            if (message.data === cancel) end('Request ended', false);
            else if (awaitingReceipt && message.data === filled && current()) {
                end('Filled · Review before signing in', false);
            } else stop();
        };
        port.onmessageerror = stop;
        try {
            report('Waiting for approval');
            const endpoint = await provision(origin, signal);
            const entry = await request(endpoint, origin, signal, current);
            if (!current()) throw Error('Stale site');
            if (!entry) return end('Denied', true);
            // Never forward grant, profile or other route metadata. Drop all
            // references to the reply before waiting for the DOM receipt.
            port.postMessage({ username: entry.username, password: entry.password });
            awaitingReceipt = true;
        } catch { stop(); }
    };
    window.addEventListener('message', receive, { signal });
    return stop;
}
