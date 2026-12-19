import { spyOn } from 'bun:test';

// Drive sync deadlines directly. Bun's asynchronous test runner and the
// actual work performed between callbacks must keep running on real time.
export function deadlineClock() {
    let now = Date.now();
    let nextId = 1;
    const pending = new Map<number, { at: number; run(): void }>();
    const date = spyOn(Date, 'now').mockImplementation(() => now);
    function schedule(run: () => void, delay = 0) {
        const id = nextId++;
        pending.set(id, { at: now + delay, run });
        return id;
    }
    function repeat(run: () => void, delay: number) {
        if (!Number.isFinite(delay) || delay <= 0) throw Error('expected a positive interval');
        const id = schedule(tick, delay);
        function tick() {
            pending.set(id, { at: now + delay, run: tick });
            run();
        }
        return id;
    }
    function cancel(id: unknown) { pending.delete(Number(id)); }
    // Browser handles are numbers and Bun handles are objects. The code under
    // test only passes them back to the corresponding cancellation function.
    const timers: {
        setTimeout(run: () => void, delay?: number): unknown;
        setInterval(run: () => void, delay: number): unknown;
    } = globalThis;
    const start = spyOn(timers, 'setTimeout').mockImplementation(schedule);
    const stop = spyOn(globalThis, 'clearTimeout').mockImplementation(cancel);
    const interval = spyOn(timers, 'setInterval').mockImplementation(repeat);
    const clear = spyOn(globalThis, 'clearInterval').mockImplementation(cancel);

    function target(ms: number) {
        const end = now + ms;
        if (!Number.isFinite(end) || end < now) throw Error('invalid time step');
        return end;
    }
    // On wake, queued messages can arrive before an overdue timer is dispatched.
    function sleep(ms: number) {
        now = target(ms);
    }
    function advance(ms: number) {
        const end = target(ms);
        // Equal deadlines fire in registration order. A callback can cancel
        // or replace another timer, so reconsider the queue after each one.
        for (;;) {
            const next = [...pending].sort(([, a], [, b]) => a.at - b.at)[0];
            if (!next || next[1].at > end) break;
            const [id, { at, run }] = next;
            pending.delete(id);
            now = Math.max(now, at);
            run();
        }
        now = end;
    }

    function restore() {
        clear.mockRestore();
        interval.mockRestore();
        stop.mockRestore();
        start.mockRestore();
        date.mockRestore();
        pending.clear();
    }
    return { advance, sleep, get pendingCount() { return pending.size; }, [Symbol.dispose]: restore };
}
