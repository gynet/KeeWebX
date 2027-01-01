import { popupUrl, validDeadline } from './site-contract';
import { webPushAudience } from '../../../../../shared/mesh/src/push-endpoint';
import { stillSelected, type SiteGate } from './site-gate';

declare const __LOGIN_ORIGINS__: readonly string[];

// Firefox + Violentmonkey content world only. Manager requests can follow
// redirects despite its option. No manager request grant or page-world fallback.
export function reminderPort(until: number, gate?: SiteGate) {
    const { port1, port2 } = new MessageChannel();
    const stop = new AbortController();
    const close = () => { stop.abort(); port1.close(); };
    const timer = setTimeout(close, until - Date.now());
    const { signal } = stop;
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    if (gate?.signal.aborted) { close(); return port2; }
    gate?.signal.addEventListener('abort', close, { signal });
    window.addEventListener('pagehide', close, { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) close(); }, { signal });
    let used = false;
    port1.onmessage = async event => {
        if (!event.data || used || !validDeadline(until) || document.hidden || location.href !== popupUrl) return close();
        used = true;
        let status = 0;
        try {
            const { url, authorization } = event.data;
            if (__LOGIN_ORIGINS__.length) throw Error('Local fixture');
            webPushAudience(url);
            if (typeof authorization !== 'string' || authorization.length > 1024 ||
                !/^vapid t=[\w-]+\.[\w-]+\.[\w-]{86}, k=[\w-]{87}$/.test(authorization)) throw Error('Invalid authorization');
            if (!await stillSelected(gate) || signal.aborted || !validDeadline(until) || document.hidden ||
                location.href !== popupUrl) return close();
            const response = await fetch(url, {
                method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
                headers: { Authorization: authorization, TTL: '30' },
                signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
            });
            void response.body?.cancel().catch(() => {});
            if (!response.redirected && response.url === url) status = response.status;
        } catch { /* No endpoint or provider errors cross this port. */ }
        if (!signal.aborted) port1.postMessage(status);
        close();
    };
    return port2;
}
