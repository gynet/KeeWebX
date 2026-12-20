import { expect, test } from 'bun:test';
import { beginToolbarDrag, clampToolbar, floatingFrame, toolbarDock } from '../src/mobile-toolbar-layout';

const view = { x: 0, y: 0, width: 320, height: 740 };
const grip = { x: 288, y: 691, width: 26, height: 44 };
const pointer = (clientX: number, clientY: number, pointerId = 1) => ({ pointerId, clientX, clientY });

test('the floating toolbar fits a 320px display and keeps the right grip or More button under the finger', () => {
    const frame = floatingFrame(grip, 6);
    expect(frame).toEqual({ x: 19, y: 686, width: 300, height: 54 });
    expect(frame.width + 12).toBeLessThanOrEqual(view.width);
    const hit = { x: 241, y: 691, width: 47, height: 44 };
    for (const ratio of [0, .25, .5, 1]) {
        const pointerX = hit.x + hit.width * ratio;
        const fromMore = floatingFrame(grip, 6, { hit, pointerX });
        expect(fromMore.x + 5 + (5 + ratio) * 44).toBe(pointerX);
    }
    expect(floatingFrame(grip, 4)).toMatchObject({ x: 107, width: 212 });
});

test('small movements and secondary pointers leave a tap intact, crossing the threshold commits to drag', () => {
    const drag = beginToolbarDrag(pointer(301, 713), floatingFrame(grip, 6));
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
