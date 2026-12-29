import { type Network } from '@keewebx/p2p/transport';
import { defaultNetwork, readPreferences } from './services';

export type DiscoverySource = 'default' | 'custom';
type Preferences = { enabled: boolean; network: Network; discoverySource?: DiscoverySource };

function same(a: string[], b: string[]) {
    return a.length === b.length && a.every((value, i) => value === b[i]);
}

// Old clients saved presets and custom settings in the same format. Only the
// complete, ordered historical preset is eligible for a one-time migration.
const legacy = {
    relays: ['wss://relay.damus.io', 'wss://nos.lol'],
    stun: ['stun:stun.l.google.com:19302']
};

export function discoverySource(network: Network): DiscoverySource {
    const defaults = defaultNetwork();
    return same(network.relays, defaults.relays) && same(network.stun, defaults.stun) ? 'default' : 'custom';
}

export function readDiscoveryPreferences(read: () => string | null, save?: (value: string) => void): Preferences {
    // Read storage once. Keep validation and permission checks in services.
    let snapshot: string | null = null;
    const preferences = readPreferences(() => (snapshot = read()));
    if (!snapshot) return preferences;
    const { enabled, network } = preferences;
    let source: unknown;
    try { source = JSON.parse(snapshot)?.discoverySource; }
    catch { return preferences; }
    if (source === 'custom') return { enabled, network, discoverySource: source };
    const oldPreset = source === undefined && same(network.relays, legacy.relays) && same(network.stun, legacy.stun);
    if (oldPreset || source === 'default') {
        const { relays } = defaultNetwork();
        const next = { enabled, network: { ...network, relays }, discoverySource: 'default' as const };
        if (!same(network.relays, relays)) {
            try { save?.(JSON.stringify(next)); } catch { /* Use the upgrade in memory in a read-only profile. */ }
        }
        return next;
    }
    return preferences;
}
