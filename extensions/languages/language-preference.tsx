import { SelectControl } from 'ui-kit/components';
import { usePreferences } from 'app/app-preferences';
import { t } from 'app/i18n';
import { languages } from './catalog';
import './language-preference.css';

export function LanguagePreference({ id = 'setting-locale' }: { id?: string }) {
    const settings = usePreferences();
    const value = settings.locale || '';
    return <div class="cardlist app-preferences">
        <label class="cardlist__row language-preference" for={id}>
            <span>{t('Language')}</span>
            <SelectControl id={id} value={value} onChange={event => { settings.locale = event.currentTarget.value || null; }}>
                <option value="">{t('Browser language')}</option>
                {languages.map(({ locale, name }) => <option key={locale} value={locale} lang={locale}>{name}</option>)}
                {value && !languages.some(language => language.locale === value) &&
                    <option value={value}>{t('Current: {}', value)}</option>}
            </SelectControl>
        </label>
    </div>;
}
