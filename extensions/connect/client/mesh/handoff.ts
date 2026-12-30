// The installer pins two distinct HTTPS origins including any non-default port.
// Do not turn these constants into untrusted query parameters or a wildcard.
declare const __CONNECT_LAB_LOGIN__: string;
declare const __CONNECT_LAB_COMPANION__: string;
export const login = __CONNECT_LAB_LOGIN__;
export const companion = __CONNECT_LAB_COMPANION__;

function pinnedHost(value: string) {
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && url.origin === value && !url.hostname.endsWith('.') &&
            !url.hostname.includes('*')) return url.hostname;
    } catch { /* A malformed build must not start either side of the handoff. */ }
}

const site = pinnedHost(login);
const client = pinnedHost(companion);
export const pinned = !!site && !!client && site !== client;
export const timeoutMs = 45_000;
export const ready = 'kwx-lab/2/ready';
export const attach = 'kwx-lab/2/attach';
export const accepted = 'kwx-lab/2/accepted';
export const cancel = 'kwx-lab/2/cancel';
// Distinct from the transport ACK, this confirms the two fields were written.
export const filled = 'kwx-lab/2/filled';

export function liveTicket(until: unknown): until is number {
    const now = Date.now();
    return typeof until === 'number' && Number.isSafeInteger(until) && now < until && until <= now + timeoutMs;
}
