import { temporaryBrowserTransport } from '../../shared/p2p/src/browser/trystero';
import { invitationImage } from '../../shared/p2p/src/qr-encode';
import type { Network } from '../../shared/p2p/src/transport';
import { cachedRelay, clearRelayCache } from './relay-cache';
import { mountPopup } from './popup';
import { onConnectRelayPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { bindConnectionModes, ConnectConnection, relaySettings } from '../connect-beta/connection';
import { relayProvider } from '../connect-beta/relay-provider';

declare const __CONNECT_NETWORK__: Network;
declare const __SITES_RELAY__: boolean;

mountPopup((site, signal, scope) => {
    const network = __CONNECT_NETWORK__;
    let connection: ConnectConnection | undefined;
    const allowed = () => onConnectRelayPage() && site.current();
    const initial = relaySettings();
    if (initial.only && (!__SITES_RELAY__ || !relayProvider || !allowed())) throw Error('Relay required');
    if (__SITES_RELAY__ && relayProvider && allowed()) {
        const route = document.getElementById('route')!;
        const provider = scope ? cachedRelay(relayProvider, scope) : relayProvider;
        const relay = connection = new ConnectConnection(network, provider, signal,
            message => { route.textContent = message; }, allowed);
        relay.configure(initial.allow, initial.only);
        bindConnectionModes(relay, signal, () => {
            if (!relay.enabled) void clearRelayCache().catch(() => {
                if (!signal.aborted && !relay.enabled) route.textContent = 'Relay off. Could not clear the saved relay pass.';
            });
        }, () => {
            site.stop.abort();
            if (!relaySettings().allow) void clearRelayCache().catch(() => {});
        });
        document.getElementById('connection')!.hidden = false;
    }
    return {
        network, transport: temporaryBrowserTransport(connection?.observed), invitationImage,
        forgetRelay: __SITES_RELAY__ && connection ? clearRelayCache : undefined
    };
});
