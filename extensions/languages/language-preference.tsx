import { SelectControl } from 'ui-kit/components';
import { usePreferences } from 'app/app-preferences';
import { availableLanguages, currentLocale, t } from 'app/i18n';
import './language-preference.css';

export function LanguagePreference({ id = 'setting-locale' }: { id?: string }) {
    const settings = usePreferences();
    const languages = availableLanguages();
    const value = settings.locale ? currentLocale() : '';
    return <div class="cardlist app-preferences">
        <label class="cardlist__row language-preference" for={id}>
            <span>{t('Language')}</span>
            <SelectControl id={id} value={value} onChange={event => { settings.locale = event.currentTarget.value || null; }}>
                <option value="">{t('Browser language')}</option>
                {languages.map(({ locale, name }) => <option key={locale} value={locale} lang={locale}>{name}</option>)}
            </SelectControl>
        </label>
    </div>;
}
