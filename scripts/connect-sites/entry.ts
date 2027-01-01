import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import type { Network } from '../../shared/p2p/src/transport';
import { mountPopup } from './popup';
import { onConnectRelayPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { ConnectConnection, preference, relayAllowed } from '../connect-beta/connection';
import { relayProvider } from '../connect-beta/relay-provider';

declare const __CONNECT_NETWORK__: Network;

mountPopup((site, signal) => {
    const network = __CONNECT_NETWORK__;
    let connection: ConnectConnection | undefined;
    const allowed = () => onConnectRelayPage() && site.current();
    if (relayProvider && allowed()) {
        const toggle = document.getElementById('allow-relay') as HTMLInputElement;
        const route = document.getElementById('route')!;
        const relay = connection = new ConnectConnection(network, relayProvider, signal,
            message => { route.textContent = message; }, allowed);
        relay.configure(relayAllowed());
        toggle.checked = relay.enabled;
        toggle.addEventListener('change', event => {
            if (!toggle.disabled && event.isTrusted && allowed() && !document.hidden && document.hasFocus()) {
                relay.configure(toggle.checked);
                try { localStorage.setItem(preference, String(relay.enabled)); }
                catch { route.textContent += ' · Setting not saved'; }
            }
            toggle.checked = relay.enabled;
        }, { signal });
        window.addEventListener('storage', event => {
            if (event.key === preference || event.key === null) {
                if (relay.enabled && !relayAllowed()) site.stop.abort();
            }
        }, { signal });
        document.getElementById('connection')!.hidden = false;
    }
    return { network, transport: temporaryBrowserTransport(connection?.observed), invitationImage };
});
