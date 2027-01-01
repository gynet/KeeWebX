import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import type { Network } from '../../shared/p2p/src/transport';
import { cachedRelay, clearRelayCache } from './relay-cache';
import { mountPopup } from './popup';
import { onConnectRelayPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { ConnectConnection, preference, sitesOnlyPreference, sitesRelaySettings } from '../connect-beta/connection';
import { relayProvider } from '../connect-beta/relay-provider';

declare const __CONNECT_NETWORK__: Network;
declare const __SITES_RELAY__: boolean;

mountPopup((site, signal, scope) => {
    const network = __CONNECT_NETWORK__;
    let connection: ConnectConnection | undefined;
    const allowed = () => onConnectRelayPage() && site.current();
    const initial = sitesRelaySettings();
    if (initial.only && (!__SITES_RELAY__ || !relayProvider || !allowed())) throw Error('Relay required');
    if (__SITES_RELAY__ && relayProvider && allowed()) {
        const toggle = document.getElementById('allow-relay') as HTMLInputElement;
        const only = document.getElementById('relay-only') as HTMLInputElement;
        const options = document.getElementById('relay-options')!;
        const route = document.getElementById('route')!;
        const provider = scope ? cachedRelay(relayProvider, scope) : relayProvider;
        const relay = connection = new ConnectConnection(network, provider, signal,
            message => { route.textContent = message; }, allowed);
        relay.configure(initial.allow, initial.only);
        function reflect() {
            toggle.checked = relay.enabled;
            only.checked = relay.only;
            options.hidden = !relay.enabled;
        }
        reflect();
        function change(event: Event) {
            const mode = event.currentTarget === only;
            if (!toggle.disabled && (!mode || (relay.enabled && !only.disabled)) &&
                event.isTrusted && allowed() && !document.hidden && document.hasFocus()) {
                relay.configure(mode ? relay.enabled : toggle.checked, mode && only.checked);
                if (!relay.enabled) void clearRelayCache().catch(() => {
                    if (!signal.aborted && !relay.enabled) route.textContent = 'Relay off. Could not clear the saved relay pass.';
                });
                try {
                    if (!mode) localStorage.setItem(preference, String(relay.enabled));
                    localStorage.setItem(sitesOnlyPreference, String(relay.only));
                } catch { route.textContent += ' · Setting not saved'; }
            }
            reflect();
        }
        toggle.addEventListener('change', change, { signal });
        only.addEventListener('change', change, { signal });
        window.addEventListener('storage', event => {
            if (event.key === preference || event.key === sitesOnlyPreference || event.key === null) {
                const saved = sitesRelaySettings();
                if (relay.enabled && !saved.allow) {
                    site.stop.abort();
                    void clearRelayCache().catch(() => {});
                } else if (saved.only !== relay.only) site.stop.abort();
            }
        }, { signal });
        document.getElementById('connection')!.hidden = false;
    }
    return {
        network, transport: temporaryBrowserTransport(connection?.observed), invitationImage,
        forgetRelay: __SITES_RELAY__ && connection ? clearRelayCache : undefined
    };
});
