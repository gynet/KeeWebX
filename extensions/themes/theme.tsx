import { SelectControl } from 'ui-kit/components';
import { useEffect, useState } from 'preact/hooks';
import { storageKey } from 'comp/settings/storage-namespace';
import { createPaletteController, palettes, palettePairs, type PaletteChoice, type PalettePair } from './palette-controller';
import { t } from 'app/i18n';

export const theme = createPaletteController(storageKey('uiTheme'), storageKey('uiPalettePair'), storageKey('appSettings'));

export function ThemeSelect() {
    const [state, setState] = useState(theme.state);
    useEffect(() => theme.subscribe(() => setState(theme.state())), []);

    return <>
        <label class="cardlist__row">
            <span>{t('Theme')}</span>
            <SelectControl aria-label={t('Theme')} value={state.choice}
                onChange={event => theme.set(event.currentTarget.value as PaletteChoice)}>
                <option value="system">{t('System')}</option>
                {Object.entries(palettes).map(([id, palette]) => <option key={id} value={id}>{t(palette.name)}</option>)}
            </SelectControl>
        </label>
        {state.choice === 'system' && <label class="cardlist__row">
            <span>{t('System palette')}</span>
            <SelectControl aria-label={t('System palette')} value={state.pair}
                onChange={event => theme.setPair(event.currentTarget.value as PalettePair)}>
                {Object.entries(palettePairs).map(([id, pair]) => <option key={id} value={id}>{t(pair.name)}</option>)}
            </SelectControl>
        </label>}
    </>;
}
