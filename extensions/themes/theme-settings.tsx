import { ThemeSelect } from './theme';
import { SelectControl } from 'ui-kit/components';
import { useState } from 'preact/hooks';
import { RuntimeInfo } from 'const/runtime-info';
import { ExtensionDataError } from 'extension-contract/strict-json';
import { ThemeDirectoryError } from 'extension-contract/theme-directory';
import { isThemePackCompatible } from 'extension-contract/theme-pack';
import { t } from 'app/i18n';
import { coreThemeExtensions } from './palettes';
import { canBrowseThemes, communityThemes, useCommunityThemes } from './theme-runtime';
import { installedThemes, ThemeSettingsError } from './theme-store';
import './theme-settings.css';

export function themeSettingsError(error: unknown) {
    if (error instanceof ThemeDirectoryError) {
        switch (error.code) {
            case 'signature': return t('KeeWebX could not verify the theme directory signature.');
            case 'expired': return t('Refresh the theme directory to continue.');
            case 'rollback': return t('A newer theme directory was already verified.');
            case 'integrity': return t('The theme package differs from the verified directory entry.');
            case 'withdrawn': return t('This theme was withdrawn from the directory.');
        }
    }
    if (error instanceof ExtensionDataError) {
        switch (error.code) {
            case 'size': return t('Choose a theme pack under 128 KB.');
            case 'json': return t('This file is not a valid JSON theme pack.');
            case 'version': return t('The pack version is invalid or requires a newer KeeWebX.');
            case 'contrast': return t('The theme colors need stronger contrast.');
            default: return t('This file contains unsupported theme data.');
        }
    }
    if (error instanceof ThemeSettingsError) {
        switch (error.code) {
            case 'different-author': return t('An installed pack uses this ID with a different author.');
            case 'old-version': return t('A newer version of this theme pack is installed.');
            case 'same-version': return t('The installed version has different content. Choose a newer version.');
            case 'limit': return t('Remove a theme pack to make room for this one.');
            case 'missing': return t('This theme is no longer installed.');
            case 'incompatible': return t('This theme requires a newer KeeWebX version.');
        }
    }
    return t('KeeWebX could not save this change in browser storage.');
}

export function CoreThemeSettings({ onBrowse }: { onBrowse(): void }) {
    return <>
        <p class="muted">{t('Choose your theme in Settings → Appearance.')}</p>
        <ul class="theme-library" aria-label={t('Themes')}>
            {coreThemeExtensions.map(pack => <li key={pack.id}>
                <span>{t(pack.name)}</span>
                <span class="theme-library__preview" aria-hidden="true">
                    {[pack.light, pack.dark].map(({ id, colors }) =>
                        <span key={id} style={{ background: colors[0], color: colors[3] }} />)}
                </span>
            </li>)}
        </ul>
        {canBrowseThemes() && <button type="button" class="pill" onClick={onBrowse}>{t('Browse themes')}</button>}
    </>;
}

interface AppearanceProps {
    onBrowse(trigger: HTMLButtonElement): void;
    official: {
        choices: readonly { id: string; name: string; action?: 'install' | 'enable' | 'incompatible' }[];
        busy: boolean;
        pending: string;
        error?: string;
        selected?: string;
        select(id: string | null): Promise<void>;
    };
}

function AppearanceExtensionThemes({ onBrowse, official }: AppearanceProps) {
    const state = useCommunityThemes();
    const [error, setError] = useState('');
    const choices = installedThemes(state)
        .filter(item => !item.withdrawn && isThemePackCompatible(item.pack, RuntimeInfo.version))
        .flatMap(item => item.pack.contributes.map(pair => ({
            key: item.key + '/' + pair.id, label: pair.name, selection: { packId: item.key, pairId: pair.id }
        })));
    const selected = choices.find(choice =>
        choice.selection.packId === state.selection?.packId && choice.selection.pairId === state.selection?.pairId);
    const hasOfficial = !!official.selected || official.choices.length > 0;
    const value = official.selected ?? (state.paused ? '' : selected?.key ?? '');
    const change = async (key: string) => {
        try {
            if (official.choices.some(item => item.id === key)) await official.select(key);
            else {
                if (state.selection || key) communityThemes.select(choices.find(choice => choice.key === key)?.selection ?? null);
                if (official.selected || official.error) await official.select(null);
            }
            setError('');
        } catch (error) { setError(themeSettingsError(error)); }
    };
    return <>
        {(choices.length > 0 || hasOfficial) && <label class="cardlist__row workspace-theme-preference">
            <span>{t('Vault workspace theme')}</span>
            <SelectControl value={value} aria-busy={official.busy}
                disabled={!!official.pending || (state.paused && !hasOfficial)}
                onChange={event => {
                    const key = event.currentTarget.value;
                    event.currentTarget.value = value;
                    void change(key);
                }}>
                <option value="">{t('Built-in theme')}</option>
                {official.selected && !official.choices.some(item => item.id === official.selected) &&
                    <option value={official.selected} disabled>{official.busy ? t('Loading…') : t('Unavailable')}</option>}
                {official.choices.map(({ id, name, action }) =>
                    <option key={id} value={id} disabled={action === 'incompatible' || official.busy}>
                        {t(name)}{action && ' · ' + (action === 'incompatible' ? t('Requires an app update')
                            : action === 'enable' ? t('Enable') : t('Install'))}
                    </option>)}
                {choices.map(choice => <option key={choice.key} value={choice.key} disabled={state.paused}>{choice.label}</option>)}
            </SelectControl>
        </label>}
        {official.pending && <div class="cardlist__row muted" role="status">{official.pending} · {t('Loading…')}</div>}
        {official.error && <p class="extension-error" role="alert">{official.error}</p>}
        {canBrowseThemes() && <button type="button" class="cardlist__row settings__shortcut"
            onClick={event => onBrowse(event.currentTarget)}>{t('Browse themes')}</button>}
        {error && <p class="extension-error" role="alert">{error}</p>}
    </>;
}

export function ThemeAppearance(props: AppearanceProps) {
    return <>
        <ThemeSelect />
        <AppearanceExtensionThemes {...props} />
    </>;
}
