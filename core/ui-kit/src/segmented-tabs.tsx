export interface TabOption<Key extends string> {
    id: Key;
    label: string;
    disabled?: boolean;
}

/** Automatic activation with roving focus. The caller owns the panels and their lifetime. */
export function SegmentedTabs<Key extends string>({ prefix, label, options, active, onSelect, class: extra }: {
    prefix: string;
    label: string;
    options: readonly TabOption<Key>[];
    active: Key;
    onSelect(key: Key): void;
    class?: string;
}) {
    const enabled = options.filter(option => !option.disabled);
    const tabId = (key: Key) => prefix + '-tab-' + key;
    return <div class={extra ? 'kx-segments ' + extra : 'kx-segments'} role="tablist" aria-label={label}>
        {options.map(({ id, label, disabled }) =>
            <button key={id} type="button" role="tab" disabled={disabled}
                id={tabId(id)} aria-controls={prefix + '-panel-' + id}
                aria-selected={active === id} tabIndex={active === id ? 0 : -1}
                onClick={() => { if (!disabled) onSelect(id); }} onKeyDown={event => {
                    if (disabled || !enabled.length) return;
                    const current = enabled.findIndex(option => option.id === id);
                    let index: number;
                    switch (event.key) {
                        case 'ArrowRight': index = (current + 1) % enabled.length; break;
                        case 'ArrowLeft': index = (current + enabled.length - 1) % enabled.length; break;
                        case 'Home': index = 0; break;
                        case 'End': index = enabled.length - 1; break;
                        default: return;
                    }
                    event.preventDefault();
                    const next = enabled[index].id;
                    onSelect(next);
                    event.currentTarget.ownerDocument.getElementById(tabId(next))?.focus();
                }}>{label}</button>)}
    </div>;
}
