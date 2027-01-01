import type { AutofillHost } from 'app/extension-host/sync-contribution';
import { notificationWake } from 'app/extension-host/notifications';
import { browserScope } from './beta';

/** One hint per bound browser. A sleeping window may receive the hint before
 * or after becoming visible. Only a live authorized lookup can spend it. */
export class LookupWake {
    private readonly pending = new Map<string, () => boolean>();
    private readonly listening = new Map<string, () => void>();
    private readonly paused = new Map<string, () => void>();
    private lastWarm = -Infinity;

    constructor(private readonly host: AutofillHost) {}

    readonly receive = (event: MessageEvent) => {
        for (const link of this.host.clients) {
            if (link.origin !== browserScope) continue;
            void notificationWake(event, link).then(valid => {
                if (!valid?.() || this.host.signal.aborted) return;
                this.pending.set(link.admission, valid);
                if (!document.hidden) {
                    this.paused.get(link.admission)?.();
                    this.listening.get(link.admission)?.();
                }
            }).catch(() => {}); // Missing subscriptions never block normal discovery.
        }
    };

    bind(admission: string, signal: AbortSignal, current: () => boolean) {
        if (signal.aborted) return;
        const warm = () => {
            const valid = this.pending.get(admission);
            if (!valid || signal.aborted || document.hidden || !current()) return;
            this.pending.delete(admission);
            const { network } = this.host;
            if (!valid() || !network.relayOnly || network.turn || !network.requestRelay ||
                performance.now() - this.lastWarm < 15_000) return;
            this.lastWarm = performance.now();
            // The session provider joins an existing request or reuses its lease.
            try { void network.requestRelay(signal).catch(() => {}); }
            catch { /* A warm-up must never interrupt a normal connection. */ }
        };
        this.listening.set(admission, warm);
        signal.addEventListener('abort', () => {
            if (this.listening.get(admission) === warm) this.listening.delete(admission);
        }, { once: true });
        warm();
    }

    /** Only expedite an existing transport retry. Never restart a rejected
     * lookup or open another channel alongside a working one. */
    delay(admission: string, signal: AbortSignal) {
        return new Promise<void>(resolve => {
            if (signal.aborted) return resolve();
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                if (this.paused.get(admission) === done) this.paused.delete(admission);
                resolve();
            };
            const timer = setTimeout(done, 1200);
            this.paused.set(admission, done);
            signal.addEventListener('abort', done, { once: true });
        });
    }
}
