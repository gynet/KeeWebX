export type HeartbeatEvent = 'sent' | 'ack' | 'failed' | 'timeout' | 'sleep_gap';
export type PeerRole = 'browser' | 'headless';

type Report = (event: HeartbeatEvent, latency?: number) => void;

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
    report?: Report, role: PeerRole = 'headless') {
    const monitor = new HeartbeatMonitor(ping, lost, intervals[role], report);
    return { stop: monitor.stop.bind(monitor), probe: monitor.probe, pause: monitor.pause.bind(monitor) };
}

class HeartbeatMonitor {
    private timer: ReturnType<typeof setTimeout>;
    private stopped = false;
    private pending = false;
    private due: number;
    private generation = 0;

    constructor(private readonly ping: () => Promise<number>, private readonly lost: () => void,
        private readonly intervalMs: number, private readonly report?: Report) {
        this.due = Date.now() + intervalMs;
        this.timer = setTimeout(this.probe, intervalMs);
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
    }

    // On a brief window switch a pending response may arrive after resume.
    // Invalidate it without extending presence. The next probe starts fresh.
    pause() {
        clearTimeout(this.timer);
        this.generation++;
        this.pending = false;
    }

    private fail(event: 'timeout' | 'failed') {
        const { report, lost } = this;
        this.stop();
        report?.(event);
        lost();
    }

    // Both the periodic timer and network changes use the same callback.
    readonly probe = () => {
        if (this.stopped) return;
        const lateness = Date.now() - this.due;
        const delayed = lateness > timeoutMs;
        // A network event can run before the expired timer. Respect the same
        // deadline as finish(), including the fresh probe after a long sleep.
        if (this.pending && !delayed) {
            if (lateness >= 0) this.fail('timeout');
            return;
        }
        this.pending = true;
        const attempt = ++this.generation;
        clearTimeout(this.timer);
        this.due = Date.now() + timeoutMs;
        this.timer = setTimeout(() => this.finish(attempt, undefined, true), timeoutMs);
        const { report, ping } = this;
        if (delayed) report?.('sleep_gap');
        report?.('sent');
        void Promise.resolve().then(() => {
            if (!this.stopped && this.generation === attempt) return ping();
        }).then(ms => this.finish(attempt, ms), () => this.finish(attempt));
    };

    // On wake, a queued reply or rejection can run before the timeout.
    // All three must apply the same deadline to the same probe.
    private finish(attempt: number, ms?: number, timedOut = false) {
        if (this.stopped || !this.pending || this.generation !== attempt) return;
        const overdue = Date.now() - this.due;
        if (overdue > timeoutMs) return this.probe();
        if (timedOut || overdue >= 0) return this.fail('timeout');
        if (ms === undefined || !Number.isFinite(ms) || ms < 0) return this.fail('failed');
        clearTimeout(this.timer);
        this.pending = false;
        this.due = Date.now() + this.intervalMs;
        this.timer = setTimeout(this.probe, this.intervalMs);
        const { report } = this;
        report?.('ack', ms);
    }
}
