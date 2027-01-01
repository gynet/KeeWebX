import { pairingMode, type Network } from '@keewebx/p2p/transport';
import { connectionLog, type PairLogEvent } from './connection-log';

// One lifetime per invitation. Existing member sessions may use the same
// relay provider in parallel, so only observe calls made by this pairing.
export function pairingDiagnostics(source: Network, log = connectionLog) {
    const started = performance.now();
    let ended = false;
    function record(event: PairLogEvent) {
        if (!ended) log.record(event, { durationMs: performance.now() - started });
    }
    const { requestRelay } = source;
    const mode = pairingMode(source);
    const network: Network = !requestRelay || mode !== 'fallback' ? source : {
        ...source,
        async requestRelay(signal) {
            record('pair.turn_requested');
            try {
                const grant = await requestRelay(signal);
                // The provider may reuse a grant. Neither a new HTTP request
                // nor a connected TURN channel can be inferred from this.
                if (!signal.aborted) record('pair.turn_ready');
                return grant;
            } catch (error) {
                if (!signal.aborted) record('pair.turn_failed');
                throw error;
            }
        }
    };
    return {
        network, record,
        begin(issuing: boolean) {
            record(issuing ? 'pair.inviting' : 'pair.joining');
            if (mode === 'fallback') record(network.relayOnly ? 'pair.relay_only' : 'pair.fallback_allowed');
            else record(mode === 'custom' ? 'pair.custom_turn' : 'pair.direct_only');
        },
        end(event: PairLogEvent) {
            record(event);
            ended = true;
        }
    };
}
