import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';

// Keep the explanation in flow so it never covers a consent control on a phone.
export function EncryptionHelp() {
    const id = useId();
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

    return <span class="device-sync__encryption" ref={root}
        onPointerLeave={() => setSource(value => value === 'hover' ? undefined : value)}>
        <strong>{t('TURN relays encrypted traffic.')}</strong>
        <button type="button" class="link" aria-label={t('About the two layers of encryption')}
            aria-expanded={open} aria-controls={id} aria-describedby={open ? id : undefined}
            onPointerEnter={e => { if (e.pointerType === 'mouse') setSource(value => value ?? 'hover'); }}
            onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setSource('focus'); }}
            onClick={() => setSource(value => value === 'click' ? undefined : 'click')}>
            <Icon name="info" size={19} />
        </button>
        <span role="tooltip" id={id} hidden={!open}>
            {t('Your KDBX file is already encrypted. The WebRTC standard requires DTLS encryption for the data channel between your devices, even when you use a relay.')}
        </span>
    </span>;
}
