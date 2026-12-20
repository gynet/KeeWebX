// Use a fresh authenticated channel after failure. Keep retries bounded when a
// peer stays offline. A visibility or network change starts a fresh cycle.
export function retryDelay(failures: number, random: () => number = Math.random) {
    if (!Number.isInteger(failures) || failures < 1 || failures > 6) return;
    return backoffDelay(failures, random);
}

export function backoffDelay(failures: number, random: () => number = Math.random) {
    return Math.min(60000, 3000 * 2 ** (failures - 1)) + Math.floor(random() * 2000);
}

/** One policy per resident peer. A renewal has already waited for discovery.
 * A recently connected link can recover quickly once, even if it flaps. */
export function createPeerRetry() {
    let nextQuickReconnect = 0;
    return (reason: 'idle' | 'disconnected' | 'failure', failures: number, now = Date.now()) => {
        if (reason === 'failure') return backoffDelay(failures);
        if (reason === 'disconnected') {
            if (now < nextQuickReconnect) return backoffDelay(failures);
            nextQuickReconnect = now + 60_000;
        }
        return 300 + Math.floor(Math.random() * 500);
    };
}

export function waitForRetry(delay: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(Error('revision link aborted'));
        function abort() {
            clearTimeout(timer);
            reject(Error('revision link aborted'));
        }
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
        }, delay);
        signal.addEventListener('abort', abort, { once: true });
    });
}
