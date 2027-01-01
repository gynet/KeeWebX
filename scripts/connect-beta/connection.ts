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
export function relaySettings() {
    try {
        const allow = relayAllowed();
        return { allow, only: allow && localStorage.getItem(sitesOnlyPreference) === 'true' };
    } catch { return { allow: false, only: false }; }
}

// The demo and the Sites picker share a browser preference, never an active
// grant. A choice in a different window can stop a session, not opt it in.
export function bindConnectionModes(connection: ConnectConnection, signal: AbortSignal,
    changed: () => void, interrupted: () => void) {
    const input = (id: string) => document.getElementById(id) as HTMLInputElement;
    const direct = input('direct-only'), fallback = input('allow-relay'), only = input('relay-only');
    function reflect() {
        direct.checked = !connection.enabled;
        fallback.checked = connection.enabled && !connection.only;
        only.checked = connection.only;
    }
    reflect();
    for (const choice of [direct, fallback, only]) {
        // A programmatic click can generate a trusted change event. Check the click itself.
        choice.addEventListener('click', event => {
            const same = choice === direct ? !connection.enabled : choice === only ? connection.only :
                connection.enabled && !connection.only;
            if (!same && choice.checked && !choice.matches(':disabled') && event.isTrusted &&
                !document.hidden && document.hasFocus() && connection.available()) {
                connection.configure(choice !== direct, choice === only);
                changed();
                try {
                    // Enable only after the routing restriction is stored. Revoke first.
                    if (!connection.enabled) localStorage.setItem(preference, 'false');
                    localStorage.setItem(sitesOnlyPreference, String(connection.only));
                    if (connection.enabled) localStorage.setItem(preference, 'true');
                    document.getElementById('relay-save-error')!.hidden = true;
                } catch { document.getElementById('relay-save-error')!.hidden = false; }
            }
            reflect();
        }, { signal });
    }
    window.addEventListener('storage', event => {
        if (event.key !== preference && event.key !== sitesOnlyPreference && event.key !== null) return;
        const saved = relaySettings();
        if ((connection.enabled && !saved.allow) || saved.only !== connection.only) interrupted();
    }, { signal });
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
    available() { return !this.signal.aborted && this.allowed(); }

    configure(allow: boolean, only = false) {
        const previous = this.access;
        this.access = undefined;
        delete this.network.requestRelay;
        delete this.network.relayOnly;
        previous?.close();
        this.last = undefined;
        if (allow && this.available()) {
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
