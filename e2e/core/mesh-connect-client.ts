// Test-only restricted browser. Keep the identity and response inside its own tab.
import { joinConnect, probeDirectProvider, receiveDirectDirectory, requestDirectFill } from '../../shared/connect/src/mesh/client';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';

const output = document.querySelector('output')!;
const code = document.querySelector('code')!;
const invitation = document.querySelector('textarea')!;
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const channel = {
    network: { relays: ['wss://relay.example.test'], stun: [] },
    transport: temporaryBrowserTransport()
};

button('join').onclick = () => pair(false);
button('show').onclick = () => pair(true);

async function pair(show: boolean) {
    button('join').disabled = button('show').disabled = true;
    const stop = new AbortController();
    const { signal } = stop;
    window.addEventListener('pagehide', () => stop.abort(), { once: true });
    const qr = document.querySelector('img')!;
    const intent = show ? {
        temporary: true,
        showRequest(text: string) { qr.src = invitationImage(text); }
    } : { invitation: invitation.value };
    invitation.value = '';
    try {
        const profile = await joinConnect({
            ...channel, signal, origin: location.origin, ...intent,
            confirm(value, active, owner) {
                if (!owner?.name || !owner.key) throw Error('Expected an authenticated network owner');
                qr.removeAttribute('src');
                code.textContent = value;
                return new Promise(resolve => {
                    button('match').disabled = false;
                    button('match').onclick = () => {
                        button('match').disabled = true;
                        code.textContent = '';
                        resolve(!active.aborted);
                    };
                    active.addEventListener('abort', () => resolve(false), { once: true });
                });
            }
        });
        output.textContent = 'paired';
        const providers = await receiveDirectDirectory(channel, profile, signal);
        if (!providers.includes(profile.link.ownerKey)) throw Error('Unexpected directory');
        const device = document.createElement('select');
        for (const key of providers) {
            device.add(new Option(key === profile.link.ownerKey ? 'Owner' : 'Member', String(device.length)));
        }
        device.selectedIndex = providers.indexOf(profile.link.ownerKey);
        document.body.append(device);
        const refresh = document.createElement('button');
        refresh.id = 'refresh';
        refresh.textContent = 'Refresh devices';
        document.body.append(refresh);
        refresh.onclick = async () => {
            refresh.disabled = true;
            output.textContent = 'refreshing';
            try {
                const fresh = await receiveDirectDirectory(channel, profile, signal);
                output.textContent = fresh.length === providers.length && fresh.every((key, i) => providers[i] === key)
                    ? 'refreshed' : 'unexpected directory';
            } catch { output.textContent = 'refresh failed'; }
            finally { refresh.disabled = false; }
        };
        const probe = document.createElement('button');
        probe.id = 'probe';
        probe.textContent = 'Check device';
        document.body.append(probe);
        probe.onclick = async () => {
            probe.disabled = button('fill').disabled = true;
            output.textContent = 'checking';
            try {
                await probeDirectProvider(channel, profile, signal, providers[device.selectedIndex]);
                output.textContent = 'online';
            } catch { output.textContent = 'probe failed'; }
            finally { probe.disabled = button('fill').disabled = false; }
        };
        output.textContent = 'ready';
        button('fill').disabled = false;
        button('fill').onclick = async () => {
            button('fill').disabled = true;
            output.textContent = 'requesting';
            try {
                const entry = await requestDirectFill(channel, profile, location.origin, signal, providers[device.selectedIndex]);
                output.textContent = entry === null ? 'denied' :
                    Object.keys(entry).length === 2 && entry.username === 'demo-user' &&
                        entry.password === 'synthetic-fill' ? 'filled' : 'unexpected entry';
            } catch { output.textContent = 'transport failed'; }
            finally { button('fill').disabled = false; }
        };
    } catch {
        output.textContent = output.textContent === 'paired' ? 'directory failed' : 'pairing failed';
    }
}
