import { type Network, validateNetwork } from '@keewebx/p2p/transport';

export function defaultNetwork(): Network {
    return {
        relays: ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'],
        stun: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']
    };
}

export function readPreferences(read: () => string | null) {
    try {
        const raw = JSON.parse(read() || 'null');
        if (raw && raw.network?.turn === undefined) {
            return { enabled: raw.enabled === true && raw.relayOnly !== true, network: savedNetwork(raw.network) };
        }
    } catch { /* Missing or corrupt preferences never authorize a connection. */ }
    return { enabled: false, network: defaultNetwork() };
}

// Whitelist discovery settings both ways. TURN is always a tab-local grant.
export function savedNetwork({ relays, stun }: Network): Network {
    validateNetwork({ relays, stun });
    return { relays: [...relays], stun: [...stun] };
}

// Pin the local connection policy before asynchronous work. Unlike saved
// discovery settings, a live session keeps the provider and its restrictions.
export function sessionNetwork(network: Network): Network {
    const { relays, stun, turn, requestRelay, relayOnly } = validateNetwork(network);
    return { relays: [...relays], stun: [...stun], turn, requestRelay, relayOnly };
}

export function serviceFields(network: Network) {
    return { relays: network.relays.join('\n'), stun: network.stun.join('\n') };
}

export function parseServices(fields: ReturnType<typeof serviceFields>): Network {
    const list = (value: string) => value.split(/\s+/).filter(Boolean);
    return validateNetwork({ relays: list(fields.relays), stun: list(fields.stun) });
}
