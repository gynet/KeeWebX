import { afterEach, expect, test } from 'bun:test';
import { LauncherPosition } from '../client/userscript/mesh/launcher-position';

const originals = ['window', 'location'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
afterEach(() => {
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function launcher(stored?: unknown, blocked = false) {
    const view = Object.assign(new EventTarget(), { width: 360, height: 640, offsetLeft: 0, offsetTop: 0 });
    const window = Object.assign(new EventTarget(), { visualViewport: view });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://login.example.test') });
    const handlers = new Map<string, (event: unknown) => void>();
    const style: Record<string, string> = {};
    const rect = () => ({ left: parseFloat(style.left), top: parseFloat(style.top) });
    const button = {
        style, getBoundingClientRect: rect, setPointerCapture() {},
        addEventListener(type: string, handler: (event: unknown) => void) { handlers.set(type, handler); }
    };
    const read = Promise.withResolvers<void>();
    const writes: unknown[] = [];
    const position = new LauncherPosition(button as unknown as HTMLButtonElement, {
        async getValue() {
            read.resolve();
            if (blocked) throw Error('Storage blocked');
            return stored;
        },
        async setValue(_, point) {
            if (blocked) throw Error('Storage blocked');
            writes.push(point);
        },
        async deleteValue() { writes.push(null); }
    });
    await read.promise;
    await Bun.sleep(0);
    const send = (type: string, x = 0, y = 0, isTrusted = true) => handlers.get(type)!({
        type, isTrusted, pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y,
        key: 'Home', preventDefault() {}
    });
    const suppressed = (detail = 1) => position.suppressClick({ isTrusted: true, detail } as MouseEvent);
    return { send, rect, view, writes, suppressed };
}

test('untrusted presses and Home are ignored, and a cancelled drag restores the saved position', async () => {
    const { send, rect, writes } = await launcher({ x: 0, y: 0 });
    send('keydown', 0, 0, false);
    send('pointerdown', 0, 0, false);
    send('pointerup', 100, 100);
    expect(rect()).toEqual({ left: 8, top: 8 });
    send('pointerdown');
    send('pointermove', 100, 100, false);
    expect(rect()).toEqual({ left: 8, top: 8 });
    send('pointermove', 100, 100);
    expect(rect()).toEqual({ left: 108, top: 108 });
    send('pointercancel');
    send('pointerup', 100, 100);
    expect(rect()).toEqual({ left: 8, top: 8 });
    await Bun.sleep(0);
    expect(writes).toEqual([]);
});

test('a drag suppresses its click but allows keyboard activation and the next slightly shaky press', async () => {
    const { send, suppressed, rect, writes } = await launcher();
    send('pointerdown');
    send('pointerup', -500, -800);
    expect(suppressed()).toBe(true);
    expect(suppressed(0)).toBe(false);
    send('pointerdown');
    send('pointermove', 3, 4);
    send('pointerup', 3, 4);
    expect(suppressed()).toBe(false);
    expect(rect()).toEqual({ left: 8, top: 8 });
    await Bun.sleep(0);
    expect(writes).toEqual([{ x: 0, y: 0 }]);
});

test('resize clamps to the visual viewport and Home removes the stored position', async () => {
    const { view, send, rect, writes } = await launcher({ x: 1, y: 0 });
    Object.assign(view, { width: 220, height: 140, offsetLeft: 20, offsetTop: 10 });
    view.dispatchEvent(new Event('resize'));
    expect(rect()).toEqual({ left: 188, top: 18 });
    send('keydown');
    expect(rect()).toEqual({ left: 176, top: 86 });
    await Bun.sleep(0);
    expect(writes).toEqual([null]);
});

test('malformed or unavailable preferences leave dragging usable', async () => {
    for (const blocked of [false, true]) {
        const { rect, send } = await launcher({ x: 1.1, y: 0 }, blocked);
        expect(rect()).toEqual({ left: 296, top: 576 });
        send('pointerdown');
        send('pointerup', -90, -90);
        await Bun.sleep(0);
        expect(rect()).toEqual({ left: 206, top: 486 });
    }
});
