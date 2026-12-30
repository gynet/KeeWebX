import { ActionRow, Card, IconTile } from 'ui-kit/components';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import { t } from '../i18n';
import { bundledPanels, bundledVersion, type CoreExtensionId, type PanelContext } from './bundled-panels';
import type { ShortcutSection } from './panel-contribution';
import { syncExtensionId, vaultSync } from './vault-sync';

export type { CoreExtensionId };
export type ExtensionRoute = 'installed' | 'browse' | CoreExtensionId;
export type OpenExtensions = (route: ExtensionRoute, trigger?: HTMLElement) => void;

export function ExtensionShortcuts({ section, onOpen }: { section: ShortcutSection; onOpen: OpenExtensions }) {
    return <>{bundledPanels.entries.map(({ id, shortcut, icon }) => shortcut?.section === section &&
        <button key={id} type="button" class="cardlist__row settings__shortcut"
            onClick={event => onOpen(id, event.currentTarget)}>
            <span>{t(shortcut.label)}</span><Icon name={icon} size={18} />
        </button>)}</>;
}

export function InstalledCoreExtensions({ model, selected, onSelect }: {
    model: AppModel;
    selected?: CoreExtensionId;
    onSelect(id: CoreExtensionId, trigger: HTMLButtonElement): void;
}) {
    const LegacyEntry = vaultSync?.LegacyEntry;
    return <section aria-labelledby="built-in-extensions-title">
        <h2 id="built-in-extensions-title" class="group-title">{t('Built-in extensions')}</h2>
        <p class="muted extensions__policy">{t('Built-in extensions update with KeeWebX and keep your settings.')}</p>
        <Card class="extension-list">
            {bundledPanels.entries.map(({ id, name, listingTitle, icon, packageVersion, describe, presentation }) =>
                <ActionRow key={id} icon={icon} label={t(listingTitle)} meta={'v' + packageVersion}
                    detail={describe(model)} descriptionId={id} aria-label={t(name)}
                    aria-describedby={id + '-meta ' + id + '-description'}
                    aria-pressed={presentation === 'page' ? undefined : selected === id}
                    onClick={event => onSelect(id, event.currentTarget)} />)}
            {LegacyEntry && <LegacyEntry model={model} onOpen={trigger => onSelect(syncExtensionId, trigger)} />}
        </Card>
    </section>;
}

export function CoreExtensionSettings({ id, ...context }: PanelContext & { id: CoreExtensionId }) {
    const panel = bundledPanels.get(id, context.runtime.graph);
    if (!panel) return <p role="alert">{t('Unavailable')}</p>;
    return <>
        <div class="extensions__detail-heading">
            <IconTile name={panel.icon} size={23} />
            <div>
                <h2 id="core-extension-heading">{t(panel.listingTitle)}</h2>
                <p class="muted">{bundledVersion(panel.packageVersion)}</p>
            </div>
        </div>
        {panel.render(context)}
    </>;
}
