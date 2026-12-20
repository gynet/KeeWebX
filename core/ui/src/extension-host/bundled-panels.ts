import type { AppModel } from 'models/app-model';
import { RuntimeInfo } from 'const/runtime-info';
import { t } from '../i18n';
import { connectPanel, type BrowserConnectionControl, type ExtensionSessionsApi } from '@keewebx/connect';
import { linkedFilePanel } from '@keewebx/linked-local-file';
import { themesPanel } from '@keewebx/themes';
import { webDavPanel } from '@keewebx/webdav';
import { bindPanel, createPanelRegistry } from './panel-contribution';
import { vaultSync } from './vault-sync';

export interface PanelContext {
    model: AppModel;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    onBrowse(): void;
    onManageLocalFile(): void;
}

const sync = vaultSync;
const bind = bindPanel<PanelContext>();
const workspace = ({ model }: PanelContext) => ({ model });

export function bundledVersion(version: string) {
    return 'v' + version + ' · ' + t('Bundled with KeeWebX {}', RuntimeInfo.version);
}

// Explicit imports preserve the standalone build and the optional Mesh build flag.
// Each adapter selects the props its settings component actually needs.
export const bundledPanels = createPanelRegistry([
    bind(webDavPanel, workspace),
    bind(linkedFilePanel, workspace),
    ...(sync ? [bind(sync, ({ model, onManageLocalFile }) => ({
        model, onManageLocalFile, versionLabel: bundledVersion(sync.extension.packageVersion)
    }))] : []),
    bind(connectPanel, ({ model, sessions, control }) => ({ model, sessions, control })),
    bind(themesPanel, ({ onBrowse }) => ({ onBrowse }))
]);

export type CoreExtensionId = typeof bundledPanels.entries[number]['id'];
