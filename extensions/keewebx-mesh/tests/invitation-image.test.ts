import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { container } from './mesh-dom';

const encode = mock((text: string) => 'local-' + text);
mock.module('@keewebx/p2p/qr', () => ({ invitationImage: encode }));
mock.module('app/i18n', () => ({ t: (text: string) => text }));
const { InvitationImage } = await import('../invitation-image');

const workers: ImageWorker[] = [];
class ImageWorker {
    onmessage!: (event: MessageEvent<string>) => void;
    onmessageerror!: () => void;
    onerror!: (event: Event) => void;
    terminate = mock(() => {});
    postMessage = mock((_text: string) => {});
    constructor() { workers.push(this); }
    reply(data: string) { this.onmessage(new MessageEvent('message', { data })); }
}

const originals = ['window', 'location', 'Worker'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
let root: Element;
const show = (text: string) => act(() => render(h(InvitationImage, { text, alt: 'Invitation' }), root));
const close = () => act(() => render(null, root));
const image = () => root.getElementsByTagName('img')[0]?.getAttribute('src');

beforeEach(() => {
    jest.useFakeTimers();
    Object.assign(globalThis, { window: globalThis, location: { protocol: 'https:' }, Worker: ImageWorker });
    workers.length = 0;
    encode.mockClear();
    root = container();
});
afterEach(async () => {
    await close();
    const timers = jest.getTimerCount();
    jest.useRealTimers();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
    expect(timers).toBe(0);
});

test('switching invitations retires the old job and ignores its queued response', async () => {
    await show('one');
    await show('two');
    await show('two');
    expect(workers).toHaveLength(2);
    const [old, current] = workers;
    expect(old.terminate).toHaveBeenCalledTimes(1);
    expect(current.postMessage).toHaveBeenCalledWith('two');
    expect(image()).toBeUndefined();
    await act(() => current.reply('new-image'));
    expect(current.terminate).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    await act(() => old.reply('old-image'));
    expect(image()).toBe('new-image');
    expect(encode).not.toHaveBeenCalled();
});

test('leaving while loading cancels both the worker and its fallback', async () => {
    await show('pending');
    await close();
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    await act(() => workers[0].onmessageerror());
    expect(encode).not.toHaveBeenCalled();
});

test('a stalled worker falls back exactly once and cannot overwrite the result', async () => {
    await show('slow');
    await act(() => { jest.advanceTimersByTime(4999); });
    expect(encode).not.toHaveBeenCalled();
    await act(() => { jest.advanceTimersByTime(1); });
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    await act(() => workers[0].reply('late'));
    expect(encode).toHaveBeenCalledTimes(1);
    expect(image()).toBe('local-slow');
});

test('a worker error immediately switches to local rendering', async () => {
    await show('blocked');
    const error = new Event('error', { cancelable: true });
    await act(() => workers[0].onerror(error));
    expect(error.defaultPrevented).toBe(true);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    expect(image()).toBe('local-blocked');
});

test('without a worker the deferred encoder can still be cancelled', async () => {
    Object.assign(globalThis, { Worker: undefined });
    await show('cancelled');
    await show('active');
    expect(encode).not.toHaveBeenCalled();
    await act(() => { jest.runAllTimers(); });
    expect(encode).toHaveBeenCalledTimes(1);
    expect(image()).toBe('local-active');
});

test('failed message delivery and local encoding show the file alternative', async () => {
    await show('broken');
    encode.mockImplementationOnce(() => { throw Error('encoding failed'); });
    await act(() => workers[0].onmessageerror());
    expect(image()).toBeUndefined();
    expect(root.getElementsByTagName('small')[0].getAttribute('role')).toBe('alert');
    expect(root.textContent).toContain('invitation file');
});
