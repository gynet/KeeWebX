import type { PanelContribution } from 'app/extension-host/panel-contribution';
import { t } from 'app/i18n';
import { coreConnectExtension } from './app/connect';
import { CoreConnectSettings } from './app/connect-settings';

declare const __KW_NEW_EXTENSION__: boolean;

export const connectPanel = {
    apiVersion: 1,
    extension: coreConnectExtension,
    icon: 'browser',
    shortcut: { section: 'security', label: coreConnectExtension.name },
    describe: () => t(__KW_NEW_EXTENSION__ ? 'Fill website logins from your vault' : 'Unavailable'),
    getSettings: () => CoreConnectSettings
} as const satisfies PanelContribution<Parameters<typeof CoreConnectSettings>[0]>;

export { coreConnectExtension, CoreConnectSettings };
export { connectMeshAccess, type ConnectMeshAccess } from './app/mesh-dependency';
export { useCoreConnect, type BrowserConnectionControl } from './app/connect';
export { NewProtocolUiHost } from './app/connect-prompts';
export type { ExtensionSessionsApi } from './app/connect-sessions';

export { ConnectAutofillListener, ConnectAutofillPanel } from './app/connect-settings';
