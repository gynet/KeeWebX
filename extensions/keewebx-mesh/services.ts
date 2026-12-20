import { defaultDiscoveryRelays, type Network, validateNetwork } from '@keewebx/p2p/transport';

export function defaultNetwork(): Network {
    return {
        relays: defaultDiscoveryRelays(),
        stun: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']
    };
}

export function readPreferences(read: () => string | null) {
    try {
        const raw = JSON.parse(read() || 'null');
        if (raw && raw.network?.turn === undefined) {
            return { enabled: raw.enabled === true, network: savedNetwork(raw.network) };
        }
    } catch { /* Missing or corrupt preferences never authorize a connection. */ }
    return { enabled: false, network: defaultNetwork() };
}

// Whitelist discovery settings both ways. TURN is always a tab-local grant.
export function savedNetwork({ relays, stun }: Network): Network {
    validateNetwork({ relays, stun });
    return { relays: [...relays], stun: [...stun] };
}

// Old presets were persisted verbatim, just like user-edited lists.
// Suggest the missing service without silently contacting a new provider.
export function suggestedDiscoveryRelay({ relays }: Network) {
    const defaults = defaultDiscoveryRelays();
    if (relays.length === 2 && relays.every((url, i) => url === defaults[i])) return defaults[2];
}

export function serviceFields(network: Network) {
    return { relays: network.relays.join('\n'), stun: network.stun.join('\n') };
}

export function parseServices(fields: ReturnType<typeof serviceFields>): Network {
    const list = (value: string) => value.split(/\s+/).filter(Boolean);
    return validateNetwork({ relays: list(fields.relays), stun: list(fields.stun) });
}
