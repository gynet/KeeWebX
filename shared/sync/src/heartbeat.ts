export type HeartbeatEvent = 'sent' | 'ack' | 'failed' | 'timeout' | 'sleep_gap';
export type PeerRole = 'browser' | 'headless';

const intervals = { browser: 25_000, headless: 15_000 };
const timeoutMs = 12_000;

// Allow one full probe cycle plus scheduling slack before declaring an
// otherwise ready session stale after sleep or a throttled timer.
export function presenceStaleMs(role: PeerRole) {
    return intervals[role] + timeoutMs + 8_000;
}

// A successful probe must come back over the already established data channel.
// The transport's own promise may never settle after a network change.
export function heartbeat(ping: () => Promise<number>, lost: () => void,
    report?: (event: HeartbeatEvent, latency?: number) => void, role: PeerRole = 'headless') {
    const intervalMs = intervals[role];
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false, pending = false;
    let due = Date.now() + intervalMs;
    let generation = 0;

    function stop() {
        stopped = true;
        clearTimeout(timer);
    }
    function fail(event: 'timeout' | 'failed') {
        stop();
        report?.(event);
        lost();
    }
    function probe() {
        if (stopped) return;
        const lateness = Date.now() - due;
        const delayed = lateness > timeoutMs;
        // A network event can run before the expired timer. Respect the same
        // deadline as finish(), including the fresh probe after a long sleep.
        if (pending && !delayed) {
            if (lateness >= 0) fail('timeout');
            return;
        }
        pending = true;
        const attempt = ++generation;
        clearTimeout(timer);
        due = Date.now() + timeoutMs;
        // On wake, a queued reply or rejection can run before the timeout.
        // All three must apply the same deadline to the same probe.
        function finish(ms?: number, timedOut = false) {
            if (stopped || !pending || generation !== attempt) return;
            const overdue = Date.now() - due;
            if (overdue > timeoutMs) return probe();
            if (timedOut || overdue >= 0) return fail('timeout');
            if (ms === undefined || !Number.isFinite(ms) || ms < 0) return fail('failed');
            clearTimeout(timer);
            pending = false;
            due = Date.now() + intervalMs;
            timer = setTimeout(probe, intervalMs);
            report?.('ack', ms);
        }
        timer = setTimeout(() => finish(undefined, true), timeoutMs);
        if (delayed) report?.('sleep_gap');
        report?.('sent');
        void Promise.resolve().then(() => {
            if (!stopped && generation === attempt) return ping();
        }).then(ms => finish(ms), () => finish());
    }
    timer = setTimeout(probe, intervalMs);
    // On a brief window switch a pending response may arrive after resume.
    // Invalidate it without extending presence. The next probe starts fresh.
    function pause() {
        clearTimeout(timer);
        generation++;
        pending = false;
    }
    return { stop, probe, pause };
}
