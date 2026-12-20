import { expect, mock, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { PairingFocus } from '../pairing-focus';

function scanner() {
    const expire = mock((): void => focus.stop());
    const focus = new PairingFocus(expire);
    const waiting = mock(() => {});
    return { focus, expire, waiting };
}

test('a scanner cannot wait or approve before showing its comparison code', async () => {
    using clock = deadlineClock();
    const { focus, waiting } = scanner();
    expect(focus.canWait).toBe(false);
    expect(focus.hide()).toBe(false);
    expect(await focus.foreground(true, waiting)).toBe(false);
    expect(await focus.foreground(false, waiting)).toBe(false);
    expect(waiting).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(0);
});

test('returning before approval keeps the code active without a background deadline', async () => {
    using clock = deadlineClock();
    const { focus, expire, waiting } = scanner();
    focus.showCode();
    expect(focus.hide()).toBe(true);
    clock.advance(119_999);
    focus.resume();
    expect(clock.pendingCount).toBe(0);
    clock.advance(120_000);
    expect(expire).not.toHaveBeenCalled();
    expect(await focus.foreground(false, waiting)).toBe(true);
    expect(waiting).not.toHaveBeenCalled();
    focus.stop();
    expect(focus.hide()).toBe(false);
    expect(await focus.foreground(false, waiting)).toBe(false);
});

test('approval observed before the hidden event waits for a foreground return exactly once', async () => {
    using clock = deadlineClock();
    const { focus, waiting, expire } = scanner();
    focus.showCode();
    const released = mock((accepted: boolean) => accepted);
    const approval = focus.foreground(true, waiting).then(released);
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(focus.hide()).toBe(true);
    clock.advance(119_999);
    await Promise.resolve();
    expect(released).not.toHaveBeenCalled();
    focus.resume();
    focus.resume();
    expect(await approval).toBe(true);
    expect(released).toHaveBeenCalledTimes(1);
    expect(focus.canWait).toBe(true);
    focus.stop();
    expect(focus.hide()).toBe(false);
    expect(clock.pendingCount).toBe(0);
    clock.advance(1);
    expect(expire).not.toHaveBeenCalled();
});

test('repeated hidden events and a late approval cannot extend the first deadline', async () => {
    using clock = deadlineClock();
    const { focus, waiting, expire } = scanner();
    focus.showCode();
    expect(focus.hide()).toBe(true);
    clock.advance(90_000);
    expect(focus.hide()).toBe(true);
    const approval = focus.foreground(true, waiting);
    expect(clock.pendingCount).toBe(1);
    clock.advance(29_999);
    expect(expire).not.toHaveBeenCalled();
    clock.advance(1);
    expect(await approval).toBe(false);
    focus.resume();
    expect(expire).toHaveBeenCalledTimes(1);
    expect(focus.canWait).toBe(false);
    expect(clock.pendingCount).toBe(0);
});

test('foreground return checks elapsed time even if the browser suspended the timeout', async () => {
    using clock = deadlineClock();
    const { focus, waiting, expire } = scanner();
    focus.showCode();
    const approval = focus.foreground(true, waiting);
    clock.sleep(120_000);
    expect(expire).not.toHaveBeenCalled();
    expect(focus.canWait).toBe(false);
    expect(focus.hide()).toBe(false);
    focus.resume();
    expect(await approval).toBe(false);
    clock.advance(0);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(clock.pendingCount).toBe(0);
});

test.each([119_999, 120_000])('approval at %i ms before resume honors the original deadline', async elapsed => {
    using clock = deadlineClock();
    const { focus, waiting } = scanner();
    focus.showCode();
    focus.hide();
    clock.sleep(elapsed);
    expect(await focus.foreground(false, waiting)).toBe(elapsed < 120_000);
    expect(waiting).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(0);
});

test('the background deadline expires without an approval and rejects late delivery', async () => {
    using clock = deadlineClock();
    const { focus, waiting, expire } = scanner();
    focus.showCode();
    focus.hide();
    clock.advance(120_000);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(await focus.foreground(true, waiting)).toBe(false);
    expect(waiting).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(0);
});

test('stopping a hidden attempt rejects a pending approval and prevents late recovery', async () => {
    using clock = deadlineClock();
    const { focus, waiting, expire } = scanner();
    focus.showCode();
    focus.hide();
    const approval = focus.foreground(true, waiting);
    focus.stop();
    focus.stop();
    expect(await approval).toBe(false);
    expect(clock.pendingCount).toBe(0);
    focus.resume();
    clock.advance(120_000);
    expect(expire).not.toHaveBeenCalled();
    expect(await focus.foreground(false, waiting)).toBe(false);
});
