// Test-only restricted browser. Keep the identity and response inside its own tab.
import { browserScope, joinConnect, probeDirectProvider, receiveDirectDirectory, requestDirectFill, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { ConnectDiscovery } from '../../shared/connect/src/mesh/discovery';
import { queryProtocol } from '../../shared/connect/src/mesh/query-contract';
import { DemoTarget } from '../../extensions/connect/client/userscript/mesh/demo-target';
import { siteForm, writeLogin } from '../../extensions/connect/client/userscript/mesh/safe-form';
import { targets } from '../../extensions/connect/client/autofill';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';

const output = document.querySelector('output')!;
const code = document.querySelector('code')!;
const invitation = document.querySelector('textarea')!;
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const sitesFixture = location.href === 'https://login.example.test/sign-in';
function fixtureTarget() {
    const fields = targets(document.querySelector<HTMLInputElement>('#username')!);
    const page = location.href;
    return { fields, remaining: () => 45_000, check: (user = '', password = '') => siteForm(fields, page, user, password) };
}
const channel = {
    network: { relays: ['wss://relay.example.test'], stun: [] },
    transport: temporaryBrowserTransport()
};

button('join').onclick = () => pair(false);
button('show').onclick = () => pair(true);

// Observe outgoing operation counts only, without exporting credentials or signing keys to the runner.
function enableLookup(profile: ConnectProfile, providers: readonly string[], signal: AbortSignal) {
    const open = channel.transport.open;
    let queries = 0, requests = 0;
    channel.transport.open = (...args) => {
        const port = open(...args);
        const send = port.send;
        port.send = (frame, ...rest) => {
            if (frame[0] === 'data' && frame[3] === queryProtocol) {
                if (frame[4] === 'query') output.dataset.queries = String(++queries);
                if (frame[4] === 'select') output.dataset.requests = String(++requests);
            }
            return send(frame, ...rest);
        };
        return port;
    };
    const fill = button('fill');
    const choices = document.getElementById('choices')!;
    fill.onclick = async event => {
        if (!event.isTrusted) return;
        const target = sitesFixture ? fixtureTarget() : new DemoTarget(fill);
        let delivered = false;
        fill.disabled = true;
        const scan = new ConnectDiscovery({
            ...channel, profile, signal, origin: location.origin, providers, lifetimeMs: target.remaining(),
            current() {
                try {
                    // The session performs a final document check after the synchronous write.
                    if (delivered) target.check(target.fields.user?.value, target.fields.password?.value);
                    else target.check();
                    return true;
                } catch { return false; }
            },
            async deliver(fields, active) {
                active.throwIfAborted();
                if (delivered) throw Error('Duplicate fill');
                writeLogin(target.fields, fields, (user, password) => target.check(user, password));
                delivered = true;
            },
            onChange(view) {
                choices.replaceChildren();
                if (view.checking || !view.accounts.length) return;
                for (const account of view.accounts) {
                    for (const source of account.sources) {
                        const choose = document.createElement('button');
                        choose.textContent = [account.username, account.vaultName, account.status,
                            source.provider.id === profile.link.ownerKey ? 'Owner' : 'Member'].join(' · ');
                        choose.onclick = async event => {
                            if (!event.isTrusted) return;
                            output.textContent = 'requesting';
                            try { output.textContent = await scan.requestAccount(account, source); }
                            catch { output.textContent = 'lookup failed'; }
                            finally { scan.close(); }
                        };
                        choices.append(choose);
                    }
                }
            }
        });
        await scan.refresh();
    };
}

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
            ...channel, signal, origin: sitesFixture ? browserScope : location.origin, ...intent,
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
        if (document.getElementById('choices')) return enableLookup(profile, providers, signal);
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
