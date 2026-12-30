import { trystero } from '../../shared/p2p/src/browser/trystero';

export const channel = { transport: trystero, network: { relays: ['wss://' + location.host + '/relay'], stun: [] } };
export const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!;
export const invitation = document.querySelector('textarea')!;

export function status(text: string) {
    document.querySelector('output')!.textContent = text;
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
