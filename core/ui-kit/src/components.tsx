import type { ComponentChildren, JSX, Ref } from 'preact';
import { Icon } from './mark';

export function Card({ class: extra, ...props }: JSX.IntrinsicElements['div']) {
    return <div {...props} class={extra ? 'kx-card ' + extra : 'kx-card'} />;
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

export function PageHeader({ title, titleId, titleRef, backLabel, onBack, mobileBack, children }: {
    title: string;
    titleId?: string;
    titleRef?: Ref<HTMLHeadingElement>;
    backLabel: string;
    onBack(): void;
    mobileBack?: boolean;
    children?: ComponentChildren;
}) {
    return <header class="settings__header">
        <div class="settings__titlebar">
            <button type="button" class={mobileBack ? 'round settings__phone-back' : 'round'}
                aria-label={backLabel} title={backLabel} onClick={onBack}>
                <Icon name="back" size={19} />
            </button>
            <h1 class="settings__title" id={titleId} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</h1>
        </div>
        {children}
    </header>;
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
