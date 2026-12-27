import { expect, test } from 'bun:test';
import { beginToolbarDrag, clampToolbar, floatingFrame, toolbarDock, toolbarLayout } from '../src/vault-toolbar-layout';

const view = { x: 0, y: 0, width: 320, height: 740 };
const grip = { x: 288, y: 691, width: 26, height: 44 };
const pointer = (clientX: number, clientY: number, pointerId = 1) => ({ pointerId, clientX, clientY });

test('the floating toolbar fits a 320px display and keeps the right grip or More button under the finger', () => {
    const frame = floatingFrame(grip, 6, 5);
    expect(frame).toEqual({ x: 19, y: 686, width: 300, height: 54 });
    expect(frame.width + 12).toBeLessThanOrEqual(view.width);
    const hit = { x: 241, y: 691, width: 47, height: 44 };
    for (const ratio of [0, .25, .5, 1]) {
        const pointerX = hit.x + hit.width * ratio;
        const fromMore = floatingFrame(grip, 6, 5, { hit, pointerX });
        expect(fromMore.x + 5 + (5 + ratio) * 44).toBe(pointerX);
    }
    expect(floatingFrame(grip, 4, 5)).toMatchObject({ x: 107, width: 212 });
});

test('small movements and secondary pointers leave a tap intact, crossing the threshold commits to drag', () => {
    const drag = beginToolbarDrag(pointer(301, 713), floatingFrame(grip, 6, 5));
    expect(drag.move(pointer(200, 0, 2), view)).toBeNull();
    expect(drag.move(pointer(301, 705), view)).toBeNull();
    expect(drag.moved).toBe(false);
    expect(drag.move(pointer(295, 707), view)).toEqual({ x: 13, y: 680 });
    expect(drag.moved).toBe(true);
    expect(drag.move(pointer(301, 713), view)).toEqual({ x: 14, y: 680 });
});

test('dragging and docking respect the visible viewport when the keyboard or a zoom shifts it', () => {
    const viewport = { x: 15, y: 80, width: 390, height: 400 };
    const frame = { x: 500, y: 800, width: 300, height: 54 };
    expect(clampToolbar(frame, viewport)).toEqual({ x: 99, y: 420 });
    expect(clampToolbar({ ...frame, x: -50, y: 0 }, viewport)).toEqual({ x: 21, y: 86 });
    expect(toolbarDock({ x: 21, y: 104 }, frame.height, viewport)).toBe('top');
    expect(toolbarDock({ x: 21, y: 105 }, frame.height, viewport)).toBe('floating');
    expect(toolbarDock({ x: 21, y: 401 }, frame.height, viewport)).toBe('floating');
    expect(toolbarDock({ x: 21, y: 402 }, frame.height, viewport)).toBe('bottom');
});

test('the collapsed reveal control uses its own size and can be dragged to either edge', () => {
    const reveal = { x: 268, y: 690, width: 44, height: 44 };
    const drag = beginToolbarDrag(pointer(290, 712), reveal);
    expect(drag.move(pointer(320, 140), view)).toEqual({ x: 270, y: 118 });
    expect(drag.move(pointer(0, 0), view)).toEqual({ x: 6, y: 6 });
});

test('the collapsed button keeps the browser rect dimensions even when they are inherited', () => {
    const rect = Object.create({ x: 268, y: 690, width: 44, height: 44 });
    const drag = beginToolbarDrag(pointer(290, 712), rect);
    expect(drag.move(pointer(100, 320), view)).toEqual({ x: 78, y: 298 });
    expect(drag.move(pointer(295, 736), view)).toEqual({ x: 270, y: 690 });
});

test('phones and larger layouts restore their own visibility, dock and drop point', () => {
    const values = new Map<string, unknown>();
    const layout = (mobile: boolean) => toolbarLayout(mobile, key => values.get(key));
    expect(layout(false)).toMatchObject({ dock: 'sidebar', hidden: false });
    expect(layout(true)).toMatchObject({ dock: 'bottom', hidden: false });

    values.set('mobileToolbarDock', 'floating');
    values.set('mobileToolbarPosition', { x: 12, y: 110 });
    values.set('mobileToolbarHidden', true);
    values.set('desktopToolbarDock', 'floating');
    values.set('desktopToolbarPosition', { x: 830, y: 400 });
    expect(layout(false)).toEqual({
        prefix: 'desktopToolbar', dock: 'floating', position: { x: 830, y: 400 }, hidden: false
    });
    expect(layout(true)).toEqual({
        prefix: 'mobileToolbar', dock: 'floating', position: { x: 12, y: 110 }, hidden: true
    });

    for (const dock of ['top', 'bottom', 'sidebar']) {
        values.set('desktopToolbarDock', dock);
        expect(layout(false).dock).toBe(dock);
        expect(layout(true).dock).toBe('floating');
    }
});

test('an invalid saved position falls back to each layout’s reachable default', () => {
    for (const position of [null, undefined, {}, { x: NaN, y: 120 }, { x: 3, y: Infinity }, { x: '24', y: 45 }]) {
        const read = (key: string) => key.endsWith('Position') ? position : 'floating';
        expect(toolbarLayout(true, read)).toMatchObject({ dock: 'bottom', position: null, hidden: false });
        expect(toolbarLayout(false, read)).toMatchObject({ dock: 'sidebar', position: null, hidden: false });
    }
    expect(toolbarLayout(true, () => 'sidebar').dock).toBe('bottom');
});

test('the drag stays anchored to More in a narrow or vertically folded sidebar', () => {
    const desktop = { x: 0, y: 0, width: 1280, height: 820 };
    const handle = { x: 22, y: 700, width: 20, height: 44 };
    const hit = { x: 10, y: 656, width: 28, height: 44 };
    const frame = floatingFrame(handle, 5, 5, { hit, pointerX: 24 });
    const drag = beginToolbarDrag(pointer(24, 678), frame);
    const point = drag.move(pointer(650, 335), desktop)!;
    expect(point.x + 5 + 4.5 * 44).toBe(650);
    expect(point.y + drag.height / 2).toBe(335);
    expect(toolbarDock(point, drag.height, desktop)).toBe('floating');
    expect(toolbarDock(drag.move(pointer(600, 2), desktop)!, drag.height, desktop)).toBe('top');
    expect(toolbarDock(drag.move(pointer(500, 820), desktop)!, drag.height, desktop)).toBe('bottom');
});
