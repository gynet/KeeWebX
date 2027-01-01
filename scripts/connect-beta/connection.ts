import { onDemoPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import type { Network } from '../../shared/p2p/src/transport';
import type { RelayAccess, RelayProvider } from './relay-provider';

export const preference = 'keewebx.connect.beta.allowRelay';
export const sitesOnlyPreference = 'keewebx.connect.sites.relayOnly';

export function relayAllowed() {
    try { return localStorage.getItem(preference) === 'true'; }
    catch { return false; }
}

// A routing preference is never permission to request a grant.
export function sitesRelaySettings() {
    try {
        const allow = relayAllowed();
        return { allow, only: allow && localStorage.getItem(sitesOnlyPreference) === 'true' };
    } catch { return { allow: false, only: false }; }
}

/** One disposable provider for all channels on this page. A captured
 * request callback must not regain authority after disabling and re-enabling. */
export class ConnectConnection {
    private access?: RelayAccess;
    private last?: 'direct' | 'relay';

    constructor(private readonly network: Network, private readonly provider: RelayProvider,
        private readonly signal: AbortSignal, private readonly render: (message: string) => void,
        private readonly allowed: () => boolean = onDemoPage) {
        signal.addEventListener('abort', () => this.configure(false), { once: true });
    }

    get enabled() { return !!this.access; }
    get only() { return this.enabled && this.network.relayOnly === true; }

    configure(allow: boolean, only = false) {
        const previous = this.access;
        this.access = undefined;
        delete this.network.requestRelay;
        delete this.network.relayOnly;
        previous?.close();
        this.last = undefined;
        if (allow && !this.signal.aborted && this.allowed()) {
            const access: RelayAccess = this.provider.create(
                () => this.access === access && !this.signal.aborted && !document.hidden && this.allowed(), this.update);
            this.access = access;
            this.network.requestRelay = signal => access.request(signal);
            if (only) this.network.relayOnly = true;
        }
        this.update();
    }

    readonly observed = (path: 'direct' | 'relay') => {
        if (this.signal.aborted || (path === 'relay' && !this.access)) return;
        this.last = path;
        this.update();
    };

    private readonly update = () => {
        if (this.signal.aborted) return;
        const state = this.access?.state;
        const mode = this.only ? 'Relay only' : this.access ? 'Relay allowed' : 'Direct only';
        if (state === 'pending') return this.render('Requesting relay access…');
        if (state === 'limit') return this.render('Relay limit reached. Try again later.');
        if (state === 'missing' || state === 'error') return this.render('Relay unavailable. Try again later.');
        const last = this.last === 'relay' ? 'Relay' : 'Direct';
        this.render(this.last ? mode + ' · Last connection: ' + last : mode);
    };
}
