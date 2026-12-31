import { trystero } from '../../shared/p2p/src/browser/trystero';
import type { ApprovalHost } from '../../extensions/connect/app/mesh/approval';

declare const __CONNECT_LAB_STUN__: string;
export const channel = { transport: trystero,
    network: { relays: ['wss://' + location.host + '/relay'], stun: [__CONNECT_LAB_STUN__] } };
export const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!;
export const invitation = document.querySelector('textarea')!;

export function status(text: string) {
    document.querySelector('output')!.textContent = text;
}

export async function fixture<T>(path: string, data: unknown, signal: AbortSignal): Promise<T> {
    const response = await fetch('/fixture/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal
    });
    if (!response.ok) throw Error('Fixture unavailable');
    return response.json();
}

export const confirmFill: ApprovalHost['confirm'] = (request, pin, cancel) =>
    confirmAccount(request.origin, pin.account, cancel);

export async function confirmAccount(origin: string, username: string, cancel: AbortSignal, details?: string) {
    const panel = document.getElementById('approval')!;
    if (!panel.hidden || cancel.aborted) return false;
    status('Approval required');
    const site = document.querySelector('strong')!;
    const account = document.querySelector('span')!;
    site.textContent = origin;
    account.textContent = username;
    const labels = document.createElement('bdi');
    if (details) {
        labels.textContent = details;
        panel.prepend(labels);
    }
    try {
        return await decide(panel, 'allow', 'deny', cancel);
    } finally {
        labels.remove();
        site.textContent = account.textContent = '';
    }
}

export function decide(panel: HTMLElement, yes: string, no: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    panel.hidden = false;
    return new Promise(resolve => {
        const cancel = () => finish(false);
        const finish = (approved: boolean) => {
            panel.hidden = true;
            signal.removeEventListener('abort', cancel);
            button(yes).onclick = button(no).onclick = null;
            resolve(approved);
        };
        button(yes).onclick = event => { if (event.isTrusted) finish(true); };
        button(no).onclick = cancel;
        signal.addEventListener('abort', cancel, { once: true });
    });
}

export async function comparison(code: string, signal: AbortSignal) {
    status('Compare both codes');
    const label = document.querySelector('code')!;
    label.textContent = code;
    try {
        return await decide(document.getElementById('compare')!, 'matches', 'reject', signal);
    } finally {
        label.textContent = '';
    }
}
