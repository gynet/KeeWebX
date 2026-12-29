import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import { PanelResizer } from 'ui-kit/panel-resizer';
import { t } from './i18n';
import './sidebar-sections.css';

const heightKey = storageKey('sidebarTagsHeight');

function savedHeight() {
    try {
        const height = Number(localStorage.getItem(heightKey));
        if (Number.isSafeInteger(height) && height > 0) return height;
    } catch { /* Storage is optional. */ }
    return null;
}

export function SidebarSections({ children, tags, mobile }: {
    children: ComponentChildren; tags: ComponentChildren; mobile: boolean;
}) {
    const sections = useRef<HTMLDivElement>(null);
    const divider = useRef<HTMLDivElement>(null);
    const [preferred, setPreferred] = useState(savedHeight);
    const [available, setAvailable] = useState(0);
    const split = !mobile && !!tags;

    useLayoutEffect(() => {
        const root = sections.current;
        const bar = divider.current;
        if (!split || !root || !bar) return;
        // Measure the space left by the vault header and the docked toolbar.
        const measure = () => setAvailable(Math.max(0, root.clientHeight - bar.offsetHeight));
        const observer = new ResizeObserver(measure);
        observer.observe(root);
        observer.observe(bar);
        measure();
        return () => observer.disconnect();
    }, [split]);

    // Keep both lists usable in short windows. A temporary clamp must never
    // replace the user's preference on rotation or when moving the toolbar.
    const min = Math.min(96, Math.floor(available * 0.48));
    const max = available - Math.min(112, Math.floor(available / 3));
    const fallback = Math.min(224, Math.round(available * 0.37));
    const height = Math.max(min, Math.min(max, preferred ?? fallback));

    function resize(value: number | null) {
        if (value === height) return;
        setPreferred(value);
        try {
            if (value === null) localStorage.removeItem(heightKey);
            else localStorage.setItem(heightKey, String(value));
        } catch { /* Keep the selection for this session. */ }
    }

    function reset() {
        divider.current?.querySelector<HTMLElement>('[role="separator"]')?.focus({ preventScroll: true });
        resize(null);
    }

    return <div class="side__sections" id="vault-sidebar-content" ref={sections}>
        <div class="side__content">{children}</div>
        {split && <div class="side__tag-divider" ref={divider}>
            <PanelResizer edge="top" label={t('Tags height')} controls="vault-sidebar-tags"
                min={min} max={max} value={height} onChange={resize} onReset={reset} />
            {preferred !== null && <button type="button" aria-label={t('Reset tags height')}
                title={t('Reset tags height')} onClick={reset}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M4 4v6h6M4 10a8 8 0 1 1 2 8" />
                </svg>
            </button>}
        </div>}
        {tags && <div class="side__tags" id="vault-sidebar-tags" style={split ? { height: `${height}px` } : undefined}>
            {tags}
        </div>}
    </div>;
}
