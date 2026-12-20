import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';

interface AnchoredDialogProps {
    anchor: HTMLButtonElement;
    label: string;
    className: string;
    onClose(): void;
    children: ComponentChildren;
}

function outside(dialog: HTMLDialogElement, event: MouseEvent) {
    if (event.target !== dialog) return false;
    const box = dialog.getBoundingClientRect();
    return event.clientX < box.left || event.clientX >= box.right ||
        event.clientY < box.top || event.clientY >= box.bottom;
}

/** Mount only while open. The browser owns modality, tab order and the top layer. */
export function AnchoredDialog({ anchor, label, className, onClose, children }: AnchoredDialogProps) {
    const dialog = useRef<HTMLDialogElement>(null);
    const backdrop = useRef(false);
    useLayoutEffect(() => {
        const panel = dialog.current!;
        const viewport = window.visualViewport;
        const place = () => {
            const rect = anchor.getBoundingClientRect();
            const left = viewport?.offsetLeft ?? 0;
            const top = viewport?.offsetTop ?? 0;
            panel.style.setProperty('--anchor-x', rect.left + 'px');
            panel.style.setProperty('--anchor-y', rect.bottom + 'px');
            panel.style.setProperty('--viewport-left', left + 'px');
            panel.style.setProperty('--viewport-top', top + 'px');
            panel.style.setProperty('--viewport-width', (viewport?.width ?? innerWidth) + 'px');
            panel.style.setProperty('--viewport-height', (viewport?.height ?? innerHeight) + 'px');
        };
        place();
        panel.showModal();
        // Responsive siblings can move the trigger after the window resize event.
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined;
        observer?.observe(anchor);
        if (anchor.parentElement) observer?.observe(anchor.parentElement);
        window.addEventListener('resize', place);
        viewport?.addEventListener('resize', place);
        viewport?.addEventListener('scroll', place);
        return () => {
            observer?.disconnect();
            window.removeEventListener('resize', place);
            viewport?.removeEventListener('resize', place);
            viewport?.removeEventListener('scroll', place);
            const restore = panel.open && panel.contains(document.activeElement);
            panel.close();
            // Safari can leave focus on the page after tapping a button.
            if (restore && anchor.isConnected && !anchor.closest('[hidden], [inert]')) {
                anchor.focus({ preventScroll: true });
            }
        };
    }, [anchor]);

    return <dialog class={`kx-anchored-dialog kx-overlay ${className}`} ref={dialog} aria-label={label}
        onCancel={event => { event.preventDefault(); onClose(); }}
        onPointerDown={event => { backdrop.current = outside(event.currentTarget, event); }}
        onClick={event => {
            // Dragging from the panel into the backdrop must not dismiss it.
            if (backdrop.current && outside(event.currentTarget, event)) onClose();
            backdrop.current = false;
        }}>
        {children}
    </dialog>;
}
