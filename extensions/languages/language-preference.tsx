import { SelectControl } from 'ui-kit/components';
import { availableLanguages, t } from 'app/i18n';
import './language-preference.css';

interface LanguagePacks {
    value: string;
    choices: readonly { locale: string; name: string; action: 'install' | 'enable' | 'incompatible' }[];
    busy: boolean;
    pending: string;
    error?: string;
    select(locale: string): void;
    refresh(): void;
}

export function LanguagePreference({ id = 'setting-locale', packs }: { id?: string; packs: LanguagePacks }) {
    const languages = availableLanguages();
    const { value } = packs;
    return <div class="cardlist app-preferences">
        <label class="cardlist__row language-preference" for={id}>
            <span>{t('Language')}</span>
            <SelectControl id={id} value={value} aria-busy={packs.busy} disabled={!!packs.pending} onChange={event => {
                const locale = event.currentTarget.value;
                // Keep the previous choice until the host has verified and saved a download.
                if (locale && !languages.some(item => item.locale === locale)) event.currentTarget.value = value;
                packs.select(locale);
            }}>
                <option value="">{t('Browser language')}</option>
                {languages.map(({ locale, name }) => <option key={locale} value={locale} lang={locale}>{name}</option>)}
                {packs.choices.map(({ locale, name, action }) =>
                    <option key={locale} value={locale} disabled={action === 'incompatible' || packs.busy}>
                        {name} · {action === 'incompatible' ? t('Requires an app update') : action === 'enable' ? t('Enable') : t('Install')}
                    </option>)}
                {packs.busy && !packs.choices.length && !packs.pending &&
                    <option disabled value="loading">{t('Loading…')}</option>}
            </SelectControl>
        </label>
        {packs.pending ? <div class="cardlist__row muted" role="status">{packs.pending} · {t('Loading…')}</div>
            : packs.error && <div class="cardlist__row">
                <span role="alert">{packs.error}</span>
                <button class="pill" type="button" disabled={packs.busy} onClick={packs.refresh}>{t('Check for pack updates')}</button>
            </div>}
    </div>;
}
