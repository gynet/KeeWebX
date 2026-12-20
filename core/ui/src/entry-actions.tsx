import { Icon } from 'ui-kit/icons';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from './i18n';
import './entry-actions.css';

/** Navigation items close their panel and return focus to the visible trigger on the way back. */
type ActionItems = (dismiss: () => HTMLButtonElement | undefined) => ComponentChildren;

/** A drag can reposition the launcher. A tap or keyboard activation still opens the actions. */
interface TriggerDrag {
    hint: string;
    onPointerDown(event: PointerEvent): void;
    onPointerMove(event: PointerEvent): boolean;
    onPointerUp(event: PointerEvent): void;
    onPointerCancel(event: PointerEvent): void;
    onLostPointerCapture(event: PointerEvent): void;
    completeTap(event: TouchEvent, activate: () => void): void;
    consumeClick(event: MouseEvent): boolean;
}

/** Keep action components mounted so their dialogs and operation guards retain state. */
export function EntryActions({ children, label = t('More actions'), title = t('Entry actions'), compact = false, drag }: {
    children: ComponentChildren | ActionItems; label?: string; title?: string; compact?: boolean; drag?: TriggerDrag;
}) {
    const panelId = useId();
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState({ left: '8px', top: '0px', maxHeight: '320px' });
    const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const close = (restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) trigger.current?.focus();
        return trigger.current ?? undefined;
    };
    useLayoutEffect(() => {
        if (!open) return;
        const viewport = window.visualViewport;
        const place = () => {
            const button = trigger.current, menu = panel.current;
            if (!button || !menu) return;
            const rect = button.getBoundingClientRect();
            const edgeLeft = (viewport?.offsetLeft ?? 0) + 8;
            const availableWidth = Math.max(44, (viewport?.width ?? innerWidth) - 16);
            // Pinch zoom can leave less space than the CSS layout viewport.
            menu.style.maxWidth = `${availableWidth}px`;
            let edgeTop = (viewport?.offsetTop ?? 0) + 8;
            let edgeBottom = (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight) - 8;
            const toolbar = document.querySelector<HTMLElement>('.mobile-toolbar');
            const dock = toolbar?.closest<HTMLElement>('.vault')?.dataset.toolbarDock;
            if (toolbar && dock !== 'floating') {
                const bounds = toolbar.getBoundingClientRect();
                if (dock === 'top') edgeTop = Math.max(edgeTop, bounds.bottom + 8);
                if (dock === 'bottom') edgeBottom = Math.min(edgeBottom, bounds.top - 8);
            }
            const below = edgeBottom - rect.bottom - 6;
            const above = rect.top - edgeTop - 6;
            const height = Math.min(520, menu.scrollHeight + menu.offsetHeight - menu.clientHeight);
            const upwards = below < height && above > below;
            const maxHeight = Math.max(44, Math.min(520, edgeBottom - edgeTop, upwards ? above : below));
            const visibleHeight = Math.min(height, maxHeight);
            const desiredTop = upwards ? rect.top - 6 - visibleHeight : rect.bottom + 6;
            const top = Math.max(edgeTop, Math.min(desiredTop, edgeBottom - visibleHeight));
            const width = menu.getBoundingClientRect().width;
            const anchor = toolbar?.contains(button) ? rect.right - width : rect.left;
            const left = Math.max(edgeLeft, Math.min(anchor, edgeLeft + availableWidth - width));
            setPosition({ left: `${left}px`, top: `${top}px`, maxHeight: `${maxHeight}px` });
        };
        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        viewport?.addEventListener('resize', place);
        viewport?.addEventListener('scroll', place);
        return () => {
            window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true);
            viewport?.removeEventListener('resize', place); viewport?.removeEventListener('scroll', place);
        };
    }, [open]);
    useEffect(() => {
        if (!open) return;
        // Lock temporarily closes retained child dialogs before recovery reopens them.
        // Keep their panel visible while they are mounted, including that closed interval.
        const hasDialog = () => !!document.querySelector('dialog[open]') || !!root.current?.querySelector('dialog');
        const outside = (event: PointerEvent) => {
            if (!hasDialog() && !root.current?.contains(event.target as Node)) close();
        };
        const keydown = (event: KeyboardEvent) => {
            // Effect cleanup may follow the render that already hid this panel.
            if (panel.current?.hidden || hasDialog()) return;
            if (event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation(); close(true);
            }
        };
        const focus = (event: FocusEvent) => {
            if (!hasDialog() && !root.current?.contains(event.target as Node)) close();
        };
        document.addEventListener('pointerdown', outside);
        document.addEventListener('keydown', keydown, true);
        document.addEventListener('focusin', focus);
        return () => {
            document.removeEventListener('pointerdown', outside);
            document.removeEventListener('keydown', keydown, true);
            document.removeEventListener('focusin', focus);
        };
    }, [open]);
    const { hint, consumeClick, completeTap, onPointerMove, ...pointers } = drag ?? {};
    return <div class="entry-more" ref={root}>
        <button type="button" class={compact ? 'round' : 'pill pill--tinted'} ref={trigger} aria-label={label}
            title={hint ? `${label} · ${hint}` : label} aria-description={hint}
            {...pointers} onPointerMove={onPointerMove && (event => {
                if (onPointerMove(event) && open) close();
            })}
            onTouchEnd={completeTap && (event => completeTap(event, () => setOpen(!open)))}
            aria-expanded={open} aria-controls={panelId} onClick={event => {
                if (!consumeClick?.(event)) setOpen(!open);
            }}
            onKeyDown={event => {
                if (event.key === 'ArrowDown') {
                    event.preventDefault(); setOpen(true);
                    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('.entry-more__panel button:not(:disabled)')?.focus());
                }
            }}><Icon name="ellipsis-h" size={22} />{!compact && <> {t('More')}</>}</button>
        <div ref={panel} id={panelId} class="entry-more__panel kx-overlay" style={position} role="group" aria-label={title} hidden={!open}>
            <div class="entry-more__heading"><span>{title}</span>
                <button type="button" class="icon-btn" aria-label={t('Close actions')} onClick={() => close(true)}><Icon name="times" size={20} /></button>
            </div>
            {typeof children === 'function' ? children(close) : children}
        </div>
    </div>;
}
