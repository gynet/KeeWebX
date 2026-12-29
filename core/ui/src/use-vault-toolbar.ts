import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import {
    beginToolbarDrag, clampToolbar, floatingFrame, toolbarDock, toolbarLayout, type ToolbarDock, type ToolbarPoint
} from './vault-toolbar-layout';
import './vault-toolbar.css';

function preference(key: string): unknown {
    try { return JSON.parse(localStorage.getItem(storageKey(key)) || 'null'); }
    catch { return null; }
}

/** Use the floating frame even when the sidebar removes the padding and border. */
function barInset(bar: HTMLElement): number {
    const style = getComputedStyle(bar);
    return parseFloat(style.getPropertyValue('--toolbar-padding')) + parseFloat(style.getPropertyValue('--toolbar-border'));
}

function save(key: string, value: unknown) {
    try { localStorage.setItem(storageKey(key), JSON.stringify(value)); }
    catch { /* Layout preferences are optional. */ }
}

function viewport() {
    const view = window.visualViewport;
    return { x: view?.offsetLeft ?? 0, y: view?.offsetTop ?? 0, width: view?.width ?? innerWidth, height: view?.height ?? innerHeight };
}

export function useVaultToolbar(mobile: boolean) {
    const region = useRef<HTMLDivElement>(null);
    const browse = useRef<HTMLButtonElement>(null);
    const reveal = useRef<HTMLButtonElement>(null);
    const grip = useRef<HTMLSpanElement>(null);
    const phone = useState(() => toolbarLayout(true, preference));
    const desktop = useState(() => toolbarLayout(false, preference));
    const [{ prefix, position, dock, hidden }, setLayout] = mobile ? phone : desktop;
    const [preview, setPreview] = useState<ToolbarPoint | null>(null);
    const [visiblePoint, setVisiblePoint] = useState<ToolbarPoint | null>(null);
    const drag = useRef<ReturnType<typeof beginToolbarDrag> | null>(null);
    const suppressClick = useRef(false);
    const touchTap = useRef(false);

    function move(next: ToolbarDock, point?: ToolbarPoint) {
        if ((next === 'sidebar' && mobile) || (next === 'floating' && !point)) return;
        setLayout(layout => ({ ...layout, dock: next, position: point ?? null }));
        if (next === 'floating') save(prefix + 'Position', point);
        save(prefix + 'Dock', next);
    }

    function setVisibility(visible: boolean) {
        // The small button can stay anywhere. Only the expanded bar snaps to an edge.
        if (visible && dock === 'floating' && reveal.current) {
            const rect = reveal.current.getBoundingClientRect();
            const target = toolbarDock(rect, rect.height, viewport());
            if (target !== 'floating') move(target);
        }
        setLayout(layout => ({ ...layout, hidden: !visible }));
        save(prefix + 'Hidden', !visible);
        requestAnimationFrame(() => {
            const target = visible ? region.current?.querySelector<HTMLButtonElement>('button:not(:disabled)') : reveal.current;
            target?.focus({ preventScroll: true });
        });
    }

    function finish(event: PointerEvent) {
        if (drag.current?.pointerId !== event.pointerId) return;
        suppressClick.current = drag.current.moved;
        drag.current = null;
        setPreview(null);
    }

    const pointers = {
        onPointerDown(event: PointerEvent) {
            if (!event.isPrimary || event.button !== 0 || drag.current) return;
            touchTap.current = false;
            const handle = event.currentTarget as HTMLElement;
            const bar = grip.current?.parentElement;
            const hit = handle.getBoundingClientRect();
            const frame = grip.current && bar
                ? floatingFrame(grip.current.getBoundingClientRect(), bar.childElementCount - 1, barInset(bar),
                    handle === grip.current ? undefined : { hit, pointerX: event.clientX })
                : hit;
            handle.setPointerCapture(event.pointerId);
            suppressClick.current = false;
            drag.current = beginToolbarDrag(event, frame);
        },
        onPointerMove(event: PointerEvent) {
            const point = drag.current?.move(event, viewport());
            if (point) setPreview(point);
            return !!point;
        },
        onPointerUp(event: PointerEvent) {
            const active = drag.current;
            if (!active || active.pointerId !== event.pointerId) return;
            const view = viewport();
            const point = active.move(event, view);
            if (point) move(hidden ? 'floating' : toolbarDock(point, active.height, view), point);
            touchTap.current = !point && event.pointerType === 'touch';
            finish(event);
        },
        onPointerCancel: finish,
        onLostPointerCapture: finish
    };

    function completeTap(event: TouchEvent, activate: () => void) {
        // Chromium can suppress the next click after a drag. Complete a confirmed tap
        // here and cancel its synthetic click to avoid toggling twice.
        if (!touchTap.current) return;
        touchTap.current = false;
        if (!event.cancelable || event.touches.length) return;
        event.preventDefault();
        activate();
    }

    function consumeClick(event: MouseEvent) {
        // A touch drag may generate no click. Never swallow the next keyboard activation.
        const consume = suppressClick.current && event.detail !== 0;
        suppressClick.current = false;
        return consume;
    }

    function nudge(event: KeyboardEvent, dismiss: () => HTMLButtonElement | undefined) {
        const dx = event.key === 'ArrowLeft' ? -24 : event.key === 'ArrowRight' ? 24 : 0;
        const dy = event.key === 'ArrowUp' ? -24 : event.key === 'ArrowDown' ? 24 : 0;
        if ((!dx && !dy) || !grip.current?.parentElement) return;
        event.preventDefault();
        event.stopPropagation();
        const bar = grip.current.parentElement;
        const rect = floatingFrame(grip.current.getBoundingClientRect(), bar.childElementCount - 1, barInset(bar));
        move('floating', clampToolbar({ ...rect, x: rect.x + dx, y: rect.y + dy }, viewport()));
        dismiss()?.focus({ preventScroll: true });
    }

    useLayoutEffect(() => {
        // Reparenting a captured handle can route lostpointercapture to the
        // document. A gesture must not transfer to the other layout.
        drag.current = null;
        suppressClick.current = false;
        touchTap.current = false;
        setPreview(null);
    }, [mobile]);

    useLayoutEffect(() => {
        // The sidebar owns both its expanded and minimized positions.
        if (dock === 'sidebar' || (!hidden && dock !== 'floating')) {
            setVisiblePoint(null);
            return;
        }
        const constrain = () => {
            const element = hidden ? reveal.current : grip.current?.parentElement;
            if (!element) return;
            const { width, height } = element.getBoundingClientRect();
            const view = viewport();
            // Let CSS handle the docked safe area until zoom or the keyboard shrinks the viewport.
            if (dock !== 'floating' && view.width >= innerWidth && view.height >= innerHeight) {
                setVisiblePoint(null);
                return;
            }
            const point = dock === 'floating' && position ? position : {
                x: view.x + view.width,
                y: dock === 'top' ? view.y : view.y + view.height
            };
            // Resizing the viewport or switching button size must not overwrite the user's drop point.
            const next = clampToolbar({ ...point, width, height }, view);
            setVisiblePoint(prev => prev?.x === next.x && prev.y === next.y ? prev : next);
        };
        constrain();
        // Toolbar actions and hit sizes can change without a viewport resize.
        const element = hidden ? reveal.current : grip.current?.parentElement;
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(constrain) : undefined;
        if (element) observer?.observe(element);
        window.addEventListener('resize', constrain);
        window.visualViewport?.addEventListener('resize', constrain);
        window.visualViewport?.addEventListener('scroll', constrain);
        return () => {
            observer?.disconnect();
            window.removeEventListener('resize', constrain);
            window.visualViewport?.removeEventListener('resize', constrain);
            window.visualViewport?.removeEventListener('scroll', constrain);
        };
    }, [mobile, dock, hidden, position]);

    const point = preview ?? (dock === 'floating' || (hidden && dock !== 'sidebar') ? visiblePoint : null);
    const style = point ? { left: `${point.x}px`, right: 'auto', top: `${point.y}px`, bottom: 'auto', margin: '0' } : undefined;
    return { region, browse, reveal, grip, pointers, completeTap, consumeClick, dock, hidden, dragging: !!preview, style, move, nudge, setVisibility };
}
