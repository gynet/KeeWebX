/** App appearance, security and vault settings. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { AppSettingsModel } from 'models/app-settings-model';
import { Icon } from 'ui-kit/mark';
import { PageHeader, SelectControl } from 'ui-kit/components';
import { SegmentedTabs } from 'ui-kit/segmented-tabs';
import { t } from './i18n';
import { ThemeSelect, AppearanceExtensionThemes } from '@keewebx/themes';
import { ClipboardLockSetting } from './clipboard-lock-setting';
import type { FileModel } from 'models/file-model';
import type { AppModel } from 'models/app-model';
import { ImportVault } from './import-vault';
import { DatabaseSettingsEditor } from './database-settings';
import { ExtensionShortcuts, type OpenExtensions } from './extension-host/installed-core';
import { discardPendingDrafts } from './pending-drafts';
import { GeneralPreferences } from './general-preferences';
import { StoragePreferences } from './storage-preferences';
import { IdlePreference, AppearancePreferences, SaveVerificationPreference, AuditPreferences, PreferencesHelp } from './app-preferences';
import { LanguagePreference } from './language-preference';
import { FaviconQuality } from './favicon-import';
import { TablePreference } from './entry-listing';
import { StandaloneReload } from './standalone-reload';
import { DiagnosticsHelp } from './diagnostics-help';
import { ProviderPreferences } from './provider-preferences';
import { RegisteredStorageSettings } from './storage-extensions';

const settings = AppSettingsModel as unknown as Record<string, unknown>;

const CLEAR_CLIPBOARD: [number, string][] = [
    [0, 'Never'],
    [5, '5 seconds'],
    [10, '10 seconds'],
    [15, '15 seconds'],
    [30, '30 seconds'],
    [60, '1 minute']
];

const SECTIONS = [
    ['appearance', 'Appearance'], ['security', 'Security'], ['saving', 'Saving and content'],
    ['database', 'Database']
] as const;
export type SettingsSection = typeof SECTIONS[number][0];

export function Settings({ onBack, model, onExtensions, hidden, initialSection = 'appearance', passkeyVaultId, credentialVaultId, onCloseVault }: {
    onBack: () => void; model: AppModel; onExtensions: OpenExtensions; hidden?: boolean;
    initialSection?: SettingsSection; passkeyVaultId?: string; credentialVaultId?: string; onCloseVault?(file: FileModel): void;
}) {
    const [section, setSection] = useState<SettingsSection>(initialSection);
    const content = useRef<HTMLElement>(null);
    const select = (next: SettingsSection) => {
        setSection(next);
        content.current?.scrollTo({ top: 0 });
    };
    const showPasskey = (id: string) => {
        select('database');
        requestAnimationFrame(() => {
            const target = Array.from(content.current?.querySelectorAll<HTMLElement>('.database-passkey') ?? [])
                .find((element) => element.dataset.vaultId === id);
            target?.scrollIntoView({ block: 'start' }); target?.focus({ preventScroll: true });
        });
    };
    useEffect(() => { if (passkeyVaultId) showPasskey(passkeyVaultId); }, [passkeyVaultId]);
    useEffect(() => {
        if (!credentialVaultId) return;
        select('database');
        requestAnimationFrame(() => {
            const form = Array.from(content.current?.querySelectorAll<HTMLElement>('.database-settings') ?? [])
                .find(element => element.dataset.vaultId === credentialVaultId);
            const input = form?.querySelector<HTMLInputElement>('input[autocomplete="new-password"]');
            input?.scrollIntoView({ block: 'center' }); input?.focus({ preventScroll: true });
        });
    }, [credentialVaultId]);
    const [, rerender] = useState(0);
    const set = (key: string, value: unknown) => {
        settings[key] = value;
        rerender((n) => n + 1);
    };

    return (
        <div class="vault vault--settings" hidden={hidden}>
            <nav class="side" aria-label={t('Settings')}>
                <button class="nav-row" id="settings-back" onClick={onBack}>
                    <Icon name="back" size={17} />
                    <span class="nav-row__label">{t('Back to vault')}</span>
                </button>
            </nav>
            <main class="settings" ref={content}>
                <div class="settings__inner">
                    <PageHeader title={t('Settings')} backLabel={t('Back to vault')} mobileBack onBack={onBack}>
                        <SegmentedTabs<SettingsSection> class="settings__tabs" prefix="settings" label={t('Settings categories')}
                            options={SECTIONS.map(([id, label]) => ({ id, label: t(label) }))}
                            active={section} onSelect={select} />
                    </PageHeader>
                    {/* Keep editors mounted across tabs so unsaved drafts and lock guards stay intact. */}
                    <section id="settings-panel-appearance" role="tabpanel" aria-labelledby="settings-tab-appearance" hidden={section !== 'appearance'}>
                    <h2 class="group-title">{t('Appearance')}</h2>
                    <section class="cardlist">
                        <ThemeSelect />
                        <AppearanceExtensionThemes onBrowse={trigger => onExtensions('browse', trigger)} />
                    </section>
                    <LanguagePreference />
                    <AppearancePreferences />
                    <TablePreference />
                    <FaviconQuality />
                    <PreferencesHelp />
                    <DiagnosticsHelp />
                    <StandaloneReload model={model} />
                    </section>
                    <section id="settings-panel-security" role="tabpanel" aria-labelledby="settings-tab-security" hidden={section !== 'security'}>
                    <h2 class="group-title">{t('Security')}</h2>
                    <section class="cardlist">
                        <IdlePreference />
                        <label class="cardlist__row">
                            <span title={t('Empties the clipboard after you copy a field')}>{t('Clear clipboard')}</span>
                            <SelectControl
                                id="setting-clipboard"
                                value={String(settings.clipboardSeconds)}
                                onChange={(e) => set('clipboardSeconds', Number(e.currentTarget.value))}
                            >
                                {CLEAR_CLIPBOARD.map(([v, label]) => (
                                    <option value={v}>{t(label)}</option>
                                ))}
                            </SelectControl>
                        </label>
                        <p class="general-preferences__help">{t('Clipboard clearing is best effort. If the browser denies clipboard access, the copied value may remain. Newer clipboard content is kept.')}</p>
                        <ClipboardLockSetting value={settings.lockOnCopy === true} onChange={value => set('lockOnCopy', value)} />
                    </section>
                    <AuditPreferences />
                    <h2 class="group-title">{t('Browser extension access')}</h2>
                    <div class="cardlist">
                        <ExtensionShortcuts section="security" onOpen={onExtensions} />
                    </div>
                    <h2 class="group-title">{t('Local passkey unlock')}</h2>
                    <section class="cardlist">
                        {model.files.map((file) => <button key={file.id} type="button" class="cardlist__row settings__shortcut"
                            onClick={() => showPasskey(file.id)}>
                            <span>{t('Set up or manage passkey unlock')} · {file.name}</span><Icon name="key" size={18} />
                        </button>)}
                    </section>
                    </section>
                    <section id="settings-panel-saving" role="tabpanel" aria-labelledby="settings-tab-saving" hidden={section !== 'saving'}>
                        <GeneralPreferences model={model} />
                        <StoragePreferences model={model} />
                        <SaveVerificationPreference />
                        <ProviderPreferences model={model} />
                        <div class="cardlist">
                            <ExtensionShortcuts section="saving" onOpen={onExtensions} />
                        </div>
                        <RegisteredStorageSettings model={model} />
                    </section>
                    <section id="settings-panel-database" role="tabpanel" aria-labelledby="settings-tab-database" hidden={section !== 'database'}>
                    <h2 class="group-title">{t('Database settings')}</h2>
                    <ImportVault model={model} />
                    {model.files.map((file) => <DatabaseSettingsEditor key={file.id} model={model} file={file} onClose={() => onCloseVault?.(file)}
                        onCancel={() => { discardPendingDrafts('database', file.id); if (model.files.length === 1) onBack(); }} />)}
                    </section>
                </div>
            </main>
        </div>
    );
}
