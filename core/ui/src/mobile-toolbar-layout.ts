export type ToolbarPoint = { x: number; y: number };
type Bounds = ToolbarPoint & { width: number; height: number };
type Pointer = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;
export type ToolbarDock = 'top' | 'bottom' | 'floating';

const dragThreshold = 8;
const edgeMargin = 6;
const dockDistance = 24;

/** The grip follows the last button. Preserve the touch offset as docked buttons shrink. */
export function floatingFrame(grip: Bounds, buttons: number, more?: { hit: Bounds; pointerX: number }): Bounds {
    const inset = 5; // Four pixels of padding and one pixel of border.
    const side = grip.height;
    const width = buttons * side + grip.width + 2 * inset;
    const gripLeft = more
        ? more.pointerX + (more.hit.x + more.hit.width - more.pointerX) * side / more.hit.width
        : grip.x;
    return { x: gripLeft - buttons * side - inset, y: grip.y - inset, width, height: side + 2 * inset };
}

export function clampToolbar(box: Bounds, view: Bounds): ToolbarPoint {
    return {
        x: Math.max(view.x + edgeMargin, Math.min(box.x, view.x + view.width - box.width - edgeMargin)),
        y: Math.max(view.y + edgeMargin, Math.min(box.y, view.y + view.height - box.height - edgeMargin))
    };
}

export function toolbarDock(point: ToolbarPoint, height: number, view: Bounds): ToolbarDock {
    if (point.y <= view.y + dockDistance) return 'top';
    if (point.y + height >= view.y + view.height - dockDistance) return 'bottom';
    return 'floating';
}

export function beginToolbarDrag({ pointerId, clientX, clientY }: Pointer, frame: Bounds) {
    // DOMRect exposes geometry through inherited getters. Spreading one loses its dimensions.
    const { x, y, width, height } = frame;
    let moved = false;
    return {
        pointerId,
        height,
        get moved() { return moved; },
        move(event: Pointer, view: Bounds) {
            if (event.pointerId !== pointerId) return null;
            const dx = event.clientX - clientX, dy = event.clientY - clientY;
            if (!moved && Math.hypot(dx, dy) <= dragThreshold) return null;
            moved = true;
            return clampToolbar({ x: x + dx, y: y + dy, width, height }, view);
        }
    };
}
