import { expect, mock, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { MeshDependency } from '../dependency';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test('disabled or unobserved providers never read storage and stale completions cannot restore access', async () => {
    let enabled = false;
    let complete!: (joined: boolean) => void;
    const read = mock(() => new Promise<boolean>(resolve => { complete = resolve; }));
    const dependency = new MeshDependency(() => enabled, read);
    const stop = dependency.subscribe(() => {});
    try {
        expect(dependency.read()).toEqual({ enabled: false, joined: false });
        await settle();
        expect(read).not.toHaveBeenCalled();
        enabled = true;
        dependency.refresh();
        await settle();
        expect(dependency.read().checking).toBe(true);
        enabled = false;
        dependency.refresh();
        complete(true);
        await settle();
        expect(dependency.read().joined).toBe(false);
    } finally { stop(); }
    enabled = true;
    dependency.refresh();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(dependency.read().signal).toBeUndefined();
});

test('one private membership read feeds several observers until the last one detaches', async () => {
    const read = mock(async () => true);
    const dependency = new MeshDependency(() => true, read);
    const first = dependency.subscribe(() => {});
    const second = dependency.subscribe(() => {});
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    const signal = dependency.read().signal!;
    first();
    expect(dependency.read().signal).toBe(signal);
    expect(signal.aborted).toBe(false);
    second();
    expect(signal.aborted).toBe(true);
    expect(dependency.read().signal).toBeUndefined();
});

test('a failed or timed-out profile read never grants readiness', async () => {
    using clock = deadlineClock();
    let complete!: (joined: boolean) => void;
    const read = mock(() => new Promise<boolean>(resolve => { complete = resolve; }));
    read.mockRejectedValueOnce(Error('offline storage unavailable'));
    const dependency = new MeshDependency(() => true, read);
    const stop = dependency.subscribe(() => {});
    try {
        await settle();
        expect(dependency.read().joined).toBe(false);
        dependency.refresh();
        await settle();
        expect(dependency.read().checking).toBe(true);
        for (const advance of [clock.advance, clock.sleep]) {
            advance(5000);
            complete(true);
            await settle();
            expect(dependency.read()).toEqual({ enabled: true, joined: false });
            dependency.refresh();
            await settle();
        }
    } finally { stop(); }
});
