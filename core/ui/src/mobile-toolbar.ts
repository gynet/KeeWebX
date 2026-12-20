import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import {
    beginToolbarDrag, clampToolbar, floatingFrame, toolbarDock, type ToolbarDock, type ToolbarPoint
} from './mobile-toolbar-layout';
import './mobile-toolbar.css';

function preference(key: string): unknown {
    try { return JSON.parse(localStorage.getItem(storageKey(key)) || 'null'); }
    catch { return null; }
}

function save(key: string, value: unknown) {
    try { localStorage.setItem(storageKey(key), JSON.stringify(value)); }
    catch { /* Layout preferences are optional. */ }
}

function savedPosition(): ToolbarPoint | null {
    const point = preference('mobileToolbarPosition') as ToolbarPoint | null;
    return point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
}

function viewport() {
    const view = window.visualViewport;
    return { x: view?.offsetLeft ?? 0, y: view?.offsetTop ?? 0, width: view?.width ?? innerWidth, height: view?.height ?? innerHeight };
}

export function useMobileToolbar(mobile: boolean) {
    const region = useRef<HTMLDivElement>(null);
    const browse = useRef<HTMLButtonElement>(null);
    const reveal = useRef<HTMLButtonElement>(null);
    const grip = useRef<HTMLSpanElement>(null);
    const [position, setPosition] = useState<ToolbarPoint | null>(savedPosition);
    const [dock, setDock] = useState<ToolbarDock>(() => {
        const value = preference('mobileToolbarDock');
        return value === 'top' || (value === 'floating' && position) ? value : 'bottom';
    });
    const [hidden, setHidden] = useState(() => preference('mobileToolbarHidden') === true);
    const [preview, setPreview] = useState<ToolbarPoint | null>(null);
    const [visiblePoint, setVisiblePoint] = useState<ToolbarPoint | null>(null);
    const drag = useRef<ReturnType<typeof beginToolbarDrag> | null>(null);
    const suppressClick = useRef(false);
    const revealTap = useRef(false);

    function move(next: ToolbarDock, point?: ToolbarPoint) {
        setDock(next);
        save('mobileToolbarDock', next);
        if (next === 'floating' && point) {
            setPosition(point);
            save('mobileToolbarPosition', point);
        }
    }

    function setVisibility(visible: boolean) {
        // The small button can stay anywhere. Only the expanded bar snaps to an edge.
        if (visible && dock === 'floating' && reveal.current) {
            const rect = reveal.current.getBoundingClientRect();
            const target = toolbarDock(rect, rect.height, viewport());
            if (target !== 'floating') move(target);
        }
        setHidden(!visible);
        save('mobileToolbarHidden', !visible);
        requestAnimationFrame(() => (visible ? browse : reveal).current?.focus({ preventScroll: true }));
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
            revealTap.current = false;
            const handle = event.currentTarget as HTMLElement;
            const bar = grip.current?.parentElement;
            const hit = handle.getBoundingClientRect();
            const frame = grip.current && bar
                ? floatingFrame(grip.current.getBoundingClientRect(), bar.childElementCount - 1,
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
            revealTap.current = hidden && !point && event.pointerType === 'touch';
            finish(event);
        },
        onPointerCancel: finish,
        onLostPointerCapture: finish
    };

    function onRevealTouchEnd(event: TouchEvent) {
        // Chromium can suppress the next click after a drag. Complete a confirmed tap
        // here and cancel its synthetic click before replacing the button.
        if (!revealTap.current) return;
        revealTap.current = false;
        if (!event.cancelable || event.touches.length) return;
        event.preventDefault();
        setVisibility(true);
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
        const rect = floatingFrame(grip.current.getBoundingClientRect(), grip.current.parentElement.childElementCount - 1);
        move('floating', clampToolbar({ ...rect, x: rect.x + dx, y: rect.y + dy }, viewport()));
        dismiss()?.focus({ preventScroll: true });
    }

    useLayoutEffect(() => {
        if (!mobile) {
            // Removing a captured handle can route lostpointercapture to the document.
            drag.current = null;
            suppressClick.current = false;
            setPreview(null);
            return;
        }
        if (!hidden && dock !== 'floating') return;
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
        window.addEventListener('resize', constrain);
        window.visualViewport?.addEventListener('resize', constrain);
        window.visualViewport?.addEventListener('scroll', constrain);
        return () => {
            window.removeEventListener('resize', constrain);
            window.visualViewport?.removeEventListener('resize', constrain);
            window.visualViewport?.removeEventListener('scroll', constrain);
        };
    }, [mobile, dock, hidden, position]);

    const point = preview ?? (hidden || dock === 'floating' ? visiblePoint : null);
    const style = point ? { left: `${point.x}px`, right: 'auto', top: `${point.y}px`, bottom: 'auto', margin: '0' } : undefined;
    return { region, browse, reveal, grip, pointers, onRevealTouchEnd, consumeClick, dock, hidden, dragging: !!preview, style, move, nudge, setVisibility };
}
