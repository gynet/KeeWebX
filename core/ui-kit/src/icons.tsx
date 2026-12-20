import { iconAssets } from './icon-assets';
import { entryIconName, uiIconName } from './icon-map';

function Glyph({ name, size }: { name: keyof typeof iconAssets; size: number }) {
    const asset = iconAssets[name];
    const attributes = {
        width: size, height: size, 'aria-hidden': 'true', focusable: 'false',
        style: { display: 'block', flexShrink: 0 }
    } as const;
    if ('path' in asset) {
        return <svg {...attributes} viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width={asset.stroke} stroke-linecap="round" stroke-linejoin="round">
            <path d={asset.path} />
        </svg>;
    }
    return <svg {...attributes} viewBox="0 0 256 256" fill="currentColor"
        dangerouslySetInnerHTML={{ __html: asset.markup }} />;
}

export function EntryIcon({ name, size = 21 }: { name?: string | null; size?: number }) {
    return <Glyph name={entryIconName(name)} size={size} />;
}

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
    return <Glyph name={uiIconName(name) ?? entryIconName(name)} size={size} />;
}

export function NavigationIcon({ name }: { name: string }) {
    return <span class="kx-nav-icon" aria-hidden="true"><Icon name={name} /></span>;
}
