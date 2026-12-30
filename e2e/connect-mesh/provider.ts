import { serveAppFill } from '../../extensions/connect/app/mesh/provider';
import { provision, status } from './endpoint';

declare const __CONNECT_LAB_LOGIN__: string;

const lifetime = new AbortController();
const panel = document.querySelector('section')!;
const entry = { id: 'fixture', origin: __CONNECT_LAB_LOGIN__, account: 'demo@example.test', revision: '1' };
const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!;
window.addEventListener('pagehide', () => lifetime.abort());
button('lock').onclick = () => lifetime.abort();
button('edit').onclick = () => { entry.revision += '1'; };

async function listen() {
    const endpoint = await provision(lifetime.signal);
    return serveAppFill(endpoint, {
        epoch: () => Number(lifetime.signal.aborted),
        permits: (peer, origin) => !lifetime.signal.aborted && peer === endpoint.peerKey && origin === entry.origin,
        select: () => entry,
        confirm(request, pin, signal) {
            status('Approval required');
            panel.hidden = false;
            document.querySelector('strong')!.textContent = request.origin;
            document.querySelector('span')!.textContent = pin.account;
            return new Promise(resolve => {
                const finish = (approved: boolean) => {
                    panel.hidden = true;
                    button('allow').onclick = button('deny').onclick = null;
                    resolve(approved);
                };
                button('allow').onclick = event => finish(event.isTrusted);
                button('deny').onclick = () => finish(false);
                signal.addEventListener('abort', () => finish(false), { once: true });
            });
        },
        read: pin => ({ username: pin.account, password: 'demo-only-123' })
    });
}

listen().then(result => status(result === 'sent' ? 'Delivered to client' : 'Denied'),
    () => status('Request ended'));
