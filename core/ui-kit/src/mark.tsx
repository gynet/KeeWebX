import { EntryIcon } from './icons';

export { Icon } from './icons';

export { Mark } from './brand-mark';

const TILE_COLORS = ['blue', 'amber', 'green', 'violet', 'slate', 'coral'] as const;

/**
 * Custom images take priority; standard icons retain their vault semantics.
 * The pastel color stays the same for the same title.
 */
export function Tile({
    title,
    icon,
    customIcon,
    large
}: {
    title: string;
    icon?: string | null;
    customIcon?: string | null;
    large?: boolean;
}) {
    const size = large ? ' tile--large' : '';
    if (customIcon) {
        return <span class={'tile tile--image' + size} aria-hidden="true">
            <img src={customIcon} alt="" decoding="async" />
        </span>;
    }
    let hash = 0;
    for (const ch of title.toLowerCase()) {
        hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    }
    const color = TILE_COLORS[hash % TILE_COLORS.length];
    return (
        <span
            class={'tile' + size}
            aria-hidden="true"
            style={{
                backgroundColor: `var(--kx-tile-${color}-base)`,
                color: `var(--kx-tile-${color}-ink)`
            }}
        >
            <EntryIcon name={icon} size={large ? 31 : 21} />
        </span>
    );
}
