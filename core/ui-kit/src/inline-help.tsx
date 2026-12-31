import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './mark';

// Keep the help button outside any label. Reading a hint must never toggle consent.
export function InlineHelp({ id, label, description, children }: {
    id: string; label: string; description: string; children: ComponentChildren;
}) {
    const root = useRef<HTMLSpanElement>(null);
    const [source, setSource] = useState<'hover' | 'focus' | 'click'>();
    const open = !!source;
    // Install dismissal before the first visible frame can receive input.
    useLayoutEffect(() => {
        if (!open) return;
        function escape(event: KeyboardEvent) {
            if (event.key !== 'Escape' || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setSource(undefined);
        }
        function outside(event: Event) {
            if (root.current && !event.composedPath().includes(root.current)) setSource(undefined);
        }
        // WebKit may send no click for a tap on plain text. Handle the end
        // of that tap only. Interactive elements still get their normal click.
        const notice = root.current?.parentElement;
        function outsideText(event: TouchEvent) {
            const target = event.target;
            if (event.touches.length || !(target instanceof Element) ||
                target.closest('button, a, input, select, textarea, label, summary, [role="button"]') ||
                !root.current || event.composedPath().includes(root.current)) return;
            if (event.cancelable) event.preventDefault();
            setSource(undefined);
        }
        // Dismiss after the target is known. Collapsing on pointerdown could
        // move a different control under the pointer before the click.
        notice?.addEventListener('touchend', outsideText, { passive: false });
        window.addEventListener('click', outside, true);
        window.addEventListener('focusin', outside, true);
        window.addEventListener('keydown', escape, true);
        return () => {
            notice?.removeEventListener('touchend', outsideText);
            window.removeEventListener('click', outside, true);
            window.removeEventListener('focusin', outside, true);
            window.removeEventListener('keydown', escape, true);
        };
    }, [open]);

    return <span class="kx-inline-help" ref={root}
        onPointerLeave={() => setSource(value => value === 'hover' ? undefined : value)}>
        {children}
        <button type="button" class="link" aria-label={label}
            aria-expanded={open} aria-controls={id} aria-describedby={open ? id : undefined}
            onPointerEnter={e => { if (e.pointerType === 'mouse') setSource(value => value ?? 'hover'); }}
            onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setSource('focus'); }}
            onClick={() => setSource(value => value === 'click' ? undefined : 'click')}>
            <Icon name="info" size={18} />
        </button>
        <small role="tooltip" id={id} hidden={!open}>{description}</small>
    </span>;
}
