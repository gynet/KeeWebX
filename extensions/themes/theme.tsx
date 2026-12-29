import { SelectControl } from 'ui-kit/components';
import { useEffect, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import { createPaletteController, palettes, type PaletteChoice } from './palette-controller';
import { t } from 'app/i18n';

export const theme = createPaletteController(storageKey('uiTheme'), storageKey('uiPalettePair'), storageKey('appSettings'));

export function useThemeMode() {
    const [state, setState] = useState(theme.state);
    useEffect(() => theme.subscribe(() => setState(theme.state())), []);
    return state;
}

export function ThemeSelect() {
    const state = useThemeMode();
    return <label class="cardlist__row">
        <span>{t('Theme')}</span>
        <SelectControl aria-label={t('Theme')} value={state.choice}
            onChange={event => theme.set(event.currentTarget.value as PaletteChoice)}>
            <option value="system">{t('System')}</option>
            {Object.entries(palettes).map(([id, palette]) => <option key={id} value={id}>{t(palette.name)}</option>)}
        </SelectControl>
    </label>;
}
