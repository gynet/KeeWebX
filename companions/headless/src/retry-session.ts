import { createPeerRetry, waitForRetry } from '@keewebx/sync/retry';
import type { Diagnostic } from './diagnostics';

interface RetryOptions {
    signal: AbortSignal;
    connectivity?: EventTarget;
    diagnostic?: Diagnostic;
    current(): void;
    onRestart?(): void;
}

// Independent sessions share backoff and wake handling, never their counters.
// Each attempt decides whether a network change requires restarting its channel.
export async function retrySession(options: RetryOptions, event: 'discovery.retry' | 'membership.notice_retry',
    attempt: (restart: () => void, active: AbortSignal) => Promise<boolean | 'idle'>, wait = waitForRetry) {
    const { current, signal, connectivity, diagnostic } = options;
    const retryDelay = createPeerRetry();
    let failures = 0;
    while (!signal.aborted) {
        current();
        // The backoff belongs to the network where discovery failed. On a
        // new network, skip any remaining delay and start a fresh cycle.
        const retry = new AbortController();
        const restart = () => retry.abort();
        const waiting = AbortSignal.any([signal, retry.signal]);
        const result = await attempt(restart, waiting);
        if (signal.aborted) break;
        current();
        if (!retry.signal.aborted) {
            // Idle discovery already has its own expanding renewal interval.
            failures = result === false ? failures + 1 : 1;
            const reason = result === 'idle' ? 'idle' : result ? 'disconnected' : 'failure';
            const retryMs = retryDelay(reason, failures);
            connectivity?.addEventListener('change', restart);
            try {
                diagnostic?.(event, { retryMs });
                await wait(retryMs, waiting);
            } catch (error) {
                if (!waiting.aborted) throw error;
            } finally {
                connectivity?.removeEventListener('change', restart);
            }
        }
        if (retry.signal.aborted) {
            failures = 0;
            options.onRestart?.();
        }
    }
}
