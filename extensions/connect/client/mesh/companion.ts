import {
    requestMemberFill, requestMeshFill, type ClientNetwork, type ConnectProfile, type FillGrant, type MeshFillClient
} from '@keewebx/connect-sdk/mesh/client';
import { accepted, cancel, companion, login, timeoutMs } from './handoff';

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

/** Runs on a dedicated trusted lab origin, never in the form page or GM store.
 * One popup owns one port and one disposable, pinned Mesh session.
 */
export function startCompanion(
    provision: (origin: string, signal: AbortSignal) => Promise<CompanionEndpoint>,
    report: (status: string) => void
) {
    const opener = window.opener;
    if (location.href !== companion + '/' || window.top !== window || !opener || opener.closed) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const stop = () => lifetime.abort();
    const expiry = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', () => clearTimeout(expiry), { once: true });
    window.addEventListener('pagehide', stop, { signal });
    const receive = async (event: MessageEvent) => {
        if (event.origin !== companion || event.source !== window || event.data?.kind !== accepted ||
            event.data.origin !== login || event.ports.length !== 1 || Object.keys(event.data).length !== 3) return;
        const { until, origin } = event.data;
        if (!Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + timeoutMs) return;
        window.removeEventListener('message', receive);
        const port = event.ports[0];
        const timer = setTimeout(stop, until - Date.now());
        port.onmessage = message => { if (message.data === cancel) stop(); };
        port.onmessageerror = stop;
        const current = () => !signal.aborted && Date.now() < until && location.href === companion + '/' &&
            window.opener === opener && !opener.closed;
        try {
            if (!current()) throw Error('Stale site');
            report('Waiting for approval');
            const endpoint = await provision(origin, signal);
            const entry = await request(endpoint, origin, signal, current);
            if (!current()) throw Error('Stale site');
            port.postMessage(entry);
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
