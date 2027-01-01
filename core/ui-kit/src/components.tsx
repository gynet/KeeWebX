import type { ComponentChildren, JSX, Ref } from 'preact';
import { useId } from 'preact/hooks';
import { Icon } from './mark';

export function Card({ class: extra, ...props }: JSX.IntrinsicElements['div']) {
    return <div {...props} class={extra ? 'kx-card ' + extra : 'kx-card'} />;
}

interface SwitchProps {
    class?: string;
    name: string;
    checked: boolean;
    disabled?: boolean;
    /** Return the committed value so a rejected change rolls back immediately. */
    onChange(checked: boolean): boolean;
}

/** Keep the hit target local to the control. WebKit can retarget a tap
 * near a sticky header to a clickable caption scrolled underneath it. */
export function Switch({ class: extra, name, checked, disabled, onChange }: SwitchProps) {
    const caption = useId();
    return <div class={extra ? 'kx-switch-row ' + extra : 'kx-switch-row'}>
        <span id={caption}>{name}</span>
        <label class="kx-switch-target">
            <input class="kx-switch" type="checkbox" aria-labelledby={caption}
                checked={checked} disabled={disabled} onChange={event => {
                    const input = event.currentTarget;
                    input.checked = onChange(input.checked);
                }} />
        </label>
    </div>;
}

/** The browser still owns the picker, focus, type-ahead and keyboard navigation. */
export function SelectControl(props: Omit<JSX.IntrinsicElements['select'], 'multiple' | 'size' | 'role'>) {
    return <span class="kx-select">
        <select {...props} />
        <Icon name="chevron" size={15} />
    </span>;
}

type IconTileProps = { class?: string; size?: number } & (
    { name: string; children?: never } | { name?: never; children: ComponentChildren }
);

/** A decorative tile. The adjacent text labels the action or object. */
export function IconTile({ name, size = 20, class: extra, children }: IconTileProps) {
    return <span aria-hidden="true" class={extra ? 'kx-icon-tile ' + extra : 'kx-icon-tile'}>
        {name ? <Icon name={name} size={size} /> : children}
    </span>;
}

/** Back and navigation never share a hit area with the scrolling controls. */
export function SettingsPage({ title, titleId, titleRef, backLabel, onBack, mobileBack, tabs, scrollRef, children }: {
    title: string;
    titleId?: string;
    titleRef?: Ref<HTMLHeadingElement>;
    backLabel: string;
    onBack(): void;
    mobileBack?: boolean;
    tabs?: ComponentChildren;
    scrollRef?: Ref<HTMLDivElement>;
    children?: ComponentChildren;
}) {
    return <main class="settings" aria-labelledby={titleId}>
        <header class="settings__header">
            <div class="settings__titlebar">
                <button type="button" class={mobileBack ? 'round settings__phone-back' : 'round'}
                    aria-label={backLabel} title={backLabel} onClick={onBack}>
                    <Icon name="back" size={19} />
                </button>
                <h1 class="settings__title" id={titleId} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</h1>
            </div>
            {tabs}
        </header>
        {/* Firefox otherwise inserts a tab stop before the active panel's controls. */}
        <div class="settings__scroll" ref={scrollRef} tabIndex={tabs ? -1 : undefined}>
            <div class="settings__inner">{children}</div>
        </div>
    </main>;
}

type ActionRowProps = Omit<JSX.IntrinsicElements['button'], 'type' | 'class'> & {
    icon: string;
    label: string;
    detail?: ComponentChildren;
    meta?: string;
    descriptionId?: string;
};

/** A list action with a leading icon, optional metadata and trailing status. */
export function ActionRow({ icon, label, detail, meta, descriptionId, children, ...button }: ActionRowProps) {
    return <button {...button} type="button" class="kx-action-row">
        <IconTile name={icon} />
        <span class="kx-action-row__copy">
            <strong>{label}</strong>
            {meta && <small class="kx-action-row__meta" id={descriptionId && descriptionId + '-meta'}>{meta}</small>}
            {detail && <small class="kx-action-row__detail muted" id={descriptionId && descriptionId + '-description'}>{detail}</small>}
        </span>
        {children}
    </button>;
}
