export type ToolbarPoint = { x: number; y: number };
type Bounds = ToolbarPoint & { width: number; height: number };
type Pointer = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;
export type ToolbarDock = 'sidebar' | 'top' | 'bottom' | 'floating';

export function toolbarLayout(mobile: boolean, read: (key: string) => unknown) {
    // Keep the original phone keys. A desktop sidebar must never become a
    // hidden dock on a phone, even if the user rotates the same tablet.
    const prefix = mobile ? 'mobileToolbar' : 'desktopToolbar';
    const candidate = read(prefix + 'Position') as ToolbarPoint | null;
    const position = candidate && Number.isFinite(candidate.x) && Number.isFinite(candidate.y)
        ? { x: candidate.x, y: candidate.y } : null;
    const saved = read(prefix + 'Dock');
    const dock: ToolbarDock = saved === 'top' || saved === 'bottom' || (saved === 'floating' && position)
        ? saved : mobile ? 'bottom' : 'sidebar';
    return { prefix, dock, position, hidden: read(prefix + 'Hidden') === true };
}

const dragThreshold = 8;
const edgeMargin = 6;
const dockDistance = 24;

/** The grip follows the last button. Preserve the touch offset as docked buttons shrink.
 *  `inset` is the bar's padding plus border, measured from the element so the
 *  frame follows the stylesheet instead of a copied constant. */
export function floatingFrame(grip: Bounds, buttons: number, inset: number, more?: { hit: Bounds; pointerX: number }): Bounds {
    const side = grip.height;
    const width = buttons * side + grip.width + 2 * inset;
    const gripLeft = more
        ? more.pointerX + (more.hit.x + more.hit.width - more.pointerX) * side / more.hit.width
        : grip.x;
    // In a collapsed rail, More can be a full row above the grip.
    const y = more ? more.hit.y + (more.hit.height - side) / 2 : grip.y;
    return { x: gripLeft - buttons * side - inset, y: y - inset, width, height: side + 2 * inset };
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
