import type { DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
import type { Network } from '../../shared/p2p/src/transport';

// The click names a single device. Only its fresh, complete and unambiguous
// reply can skip the picker. The phone still reviews the actual login.
export function reminderChoice(view: DiscoverySnapshot, target: string) {
    if (view.checking || view.accounts.length !== 1 || view.sources.length !== 1) return;
    const [source] = view.sources;
    const [account] = view.accounts;
    const row = account.recommended;
    if (source.status !== 'ready' || source.provider.id !== target || source.matches.length !== 1 ||
        !row || account.status !== 'current' || account.sources.length !== 1 ||
        account.sources[0] !== row || row.provider.id !== target || source.matches[0] !== row) return;
    return { account, row };
}

// Only an explicit relay-only request needs a grant regardless of ICE.
// Automatic mode still waits for a failed direct connection. The hosted
// picker coalesces requests and keeps the lease scoped to this pairing.
export async function warmRelay(network: Network, signal: AbortSignal) {
    if (!signal.aborted && network.relayOnly && network.requestRelay && !network.turn) {
        try { await network.requestRelay(signal); }
        catch { /* Use the provider's normal error state and retry policy. */ }
    }
}
