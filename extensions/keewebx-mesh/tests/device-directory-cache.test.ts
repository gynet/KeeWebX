import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import type { DeviceDirectory } from '../store';
import { container } from './mesh-dom';

const model = {} as AppModel;
const saved: DeviceDirectory = {
    network: { phase: 'joined', role: 'member', revision: 1, ownerKey: 'phone', networkId: 'home' },
    devices: [{ key: 'phone', name: 'Phone', secret: 'link' }], rosterVersion: 3
};
const updated: DeviceDirectory = { ...saved, devices: [{ ...saved.devices[0], name: 'Renamed' }] };
const read = mock(async () => saved);
const invalidations = new Set<() => void>();
const changes = new Set<() => void>();
const access = {
    open: true, epoch: 1,
    isCurrent: (epoch: number) => epoch === access.epoch,
    subscribeInvalidation(fn: () => void) {
        invalidations.add(fn);
        return () => invalidations.delete(fn);
    }
};
const sync = {
    deviceListVersion: '1', refreshDevices: mock(async () => {}),
    subscribe(fn: () => void) {
        changes.add(fn);
        return () => changes.delete(fn);
    }
};
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('../host', () => ({ canAccessDevices: () => access.open }));
mock.module('../store', () => ({ deviceDirectory: read }));
const { useDeviceDirectory } = await import('../use-device-directory');
const { forgetDirectory } = await import('../device-directory-cache');
let root: Element;
let clock: ReturnType<typeof deadlineClock>;
let view: ReturnType<typeof useDeviceDirectory>;
const frames: string[][] = [];
function Panel() {
    view = useDeviceDirectory(model);
    frames.push(view.list.map(d => d.name));
    return null;
}
const original = ['window', 'document'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
beforeEach(() => {
    root = container();
    clock = deadlineClock();
    frames.length = 0;
    read.mockClear();
    sync.refreshDevices.mockClear();
    sync.deviceListVersion = '1';
    access.open = true;
    Object.assign(globalThis, {
        window: Object.assign(new EventTarget(), { setTimeout }), document: new EventTarget()
    });
});
afterEach(async () => {
    await unmount();
    forgetDirectory(model);
    clock[Symbol.dispose]();
    for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
    expect(invalidations.size).toBe(0);
    expect(changes.size).toBe(0);
});
const unmount = () => act(() => render(null, root));
const settle = () => act(() => new Promise<void>(resolve => setImmediate(resolve)));
async function show() {
    frames.length = 0;
    await act(() => render(h(Panel, {}), root));
    await settle();
}

test('a panel remount immediately shows saved members for five seconds without refreshing on focus', async () => {
    await show();
    expect(view.list).toEqual(saved.devices);
    await unmount();
    clock.sleep(4999);
    await show();
    expect(frames[0]).toEqual(['Phone']);
    await act(() => { window.dispatchEvent(new Event('focus')); });
    expect(read).toHaveBeenCalledTimes(1);
    expect(sync.refreshDevices).not.toHaveBeenCalled();
    clock.sleep(1); // Resume before the suspended browser dispatches the expiry timer.
    read.mockResolvedValueOnce(updated);
    await act(() => { window.dispatchEvent(new Event('pageshow')); });
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    expect(view.list).toEqual(updated.devices);
});

test('an empty offline directory rechecks on return, and manual refresh bypasses a fresh list', async () => {
    read.mockResolvedValueOnce({ network: { phase: 'detached', revision: 0 }, devices: [] });
    await show();
    expect(view.list).toEqual([]);
    await act(() => { window.dispatchEvent(new Event('pageshow')); });
    await settle();
    expect(view.list).toEqual(saved.devices);
    read.mockResolvedValueOnce(updated);
    await act(() => view.retry());
    await settle();
    expect(sync.refreshDevices).toHaveBeenCalledTimes(1);
    expect(view.list).toEqual(updated.devices);
    expect(view.refreshing).toBe(false);
});

test('roster changes and session invalidation evict the snapshot while the panel is unmounted', async () => {
    await show();
    await unmount();
    sync.deviceListVersion = '2';
    for (const change of changes) change();
    expect(invalidations.size).toBe(0);
    await show();
    expect(frames[0]).toEqual([]);
    await unmount();
    access.open = false;
    access.epoch++;
    for (const invalidate of invalidations) invalidate();
    expect(changes.size).toBe(0);
    await show();
    expect(view.list).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    access.open = true;
    await show();
    expect(frames[0]).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
});

test('an in-flight read is shared across remounts and cannot overwrite a manual refresh', async () => {
    const pending = Promise.withResolvers<DeviceDirectory>();
    read.mockReturnValueOnce(pending.promise);
    await show();
    await unmount();
    await show();
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce(updated);
    await act(() => view.retry());
    await act(async () => pending.resolve(saved));
    await settle();
    expect(view.list).toEqual(updated.devices);
    await unmount();
    await show();
    expect(frames[0]).toEqual(['Renamed']);
    expect(read).toHaveBeenCalledTimes(2);
});

test('a timed out read cannot replace a successful retry or its cached snapshot', async () => {
    const pending = Promise.withResolvers<DeviceDirectory>();
    read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(updated);
    await show();
    await act(async () => clock.advance(5000));
    await settle();
    expect(view.failed).toBe(true);
    await act(async () => clock.advance(500));
    await act(async () => pending.resolve(saved));
    await settle();
    expect(view.failed).toBe(false);
    expect(view.list).toEqual(updated.devices);
    await unmount();
    await show();
    expect(frames[0]).toEqual(['Renamed']);
});

test('a failed explicit read leaves no previous directory to seed the next panel', async () => {
    await show();
    read.mockRejectedValueOnce(new Error('storage unavailable'));
    await act(() => view.retry());
    await settle();
    expect(view.failed).toBe(true);
    expect(view.network).toBeUndefined();
    await unmount();
    await show();
    expect(frames[0]).toEqual([]);
    expect(view.list).toEqual(saved.devices);
    expect(read).toHaveBeenCalledTimes(3);
});

test('a delayed storage response after suspension cannot beat an overdue timeout', async () => {
    const pending = Promise.withResolvers<DeviceDirectory>();
    read.mockReturnValueOnce(pending.promise);
    await show();
    clock.sleep(5001);
    pending.resolve(saved);
    await settle();
    expect(view.failed).toBe(true);
    expect(view.list).toEqual([]);
    await unmount();
    await show();
    expect(frames[0]).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
});

test('removal during a manual refresh preserves the newer roster read and discards the old pairing', async () => {
    await show();
    const before = Promise.withResolvers<DeviceDirectory>();
    const after = Promise.withResolvers<DeviceDirectory>();
    read.mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise);
    await act(() => { void view.retry(); });
    const { removed } = view;
    sync.deviceListVersion = '2';
    for (const change of changes) change();
    await show();
    await act(() => removed(saved.devices[0]));
    expect(view.list).toEqual([]);
    const replacement = { ...saved.devices[0], secret: 'new-link' };
    after.resolve({ ...saved, devices: [replacement], rosterVersion: 4 });
    await settle();
    before.resolve(saved);
    await settle();
    expect(view.list).toEqual([replacement]);
    expect(view.rosterVersion).toBe(4);
    expect(view.refreshing).toBe(false);
    expect(read).toHaveBeenCalledTimes(3);
});

test('manual refresh merges clicks and waits for peer replies after the list has updated', async () => {
    await show();
    const replies = Promise.withResolvers<void>();
    sync.refreshDevices.mockReturnValueOnce(replies.promise);
    read.mockResolvedValueOnce(updated);
    let result!: Promise<void>;
    let completed = false;
    await act(() => {
        result = view.retry();
        expect(view.retry()).toBe(result);
        void result.then(() => { completed = true; });
    });
    await settle();
    expect(view.list).toEqual(updated.devices);
    expect(view.refreshing).toBe(true);
    expect(completed).toBe(false);
    expect(sync.refreshDevices).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    await act(() => { replies.resolve(); return result; });
    expect(view.refreshing).toBe(false);
    expect(completed).toBe(true);
});

test('early peer failure keeps refresh busy until the local read settles', async () => {
    await show();
    const directory = Promise.withResolvers<DeviceDirectory>();
    read.mockReturnValueOnce(directory.promise);
    sync.refreshDevices.mockRejectedValueOnce(new Error('offline'));
    let result!: Promise<void>;
    await act(() => { result = view.retry(); });
    await settle();
    expect(view.refreshing).toBe(true);
    expect(view.list).toEqual(saved.devices);
    await act(() => { directory.resolve(updated); return result; });
    expect(view.refreshing).toBe(false);
    expect(view.failed).toBe(false);
    expect(view.list).toEqual(updated.devices);
});
