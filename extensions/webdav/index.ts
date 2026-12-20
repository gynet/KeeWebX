import type { PanelContribution } from 'app/extension-host/panel-contribution';
import type { AppModel } from 'models/app-model';
import { canOpenProvider } from 'comp/app/vault-policy';
import { t } from 'app/i18n';
import { webDavExtension } from './metadata';
import { WebDavSettings } from './webdav-settings';

export const webDavPanel = {
    apiVersion: 1,
    extension: webDavExtension,
    icon: 'cloud',
    shortcut: { section: 'saving', label: 'WebDAV settings' },
    describe: () => t(canOpenProvider(webDavExtension.providerId) ? 'Save to your WebDAV server' : 'Unavailable'),
    getSettings: () => WebDavSettings
} as const satisfies PanelContribution<{ model: AppModel }>;

export { SignInLinks, savedAuth, useWebDavFields } from './browser-auth';
export { WebDavConnectionHelp } from './webdav-connection-help';
export { webDavError } from './webdav-error';
export { WebDavSaveAs } from './webdav-save-as';
export { WebDavSettings };
export { WebDavSyncAlert, type WebDavSyncNotice, webDavSyncFailed, webDavSyncNotices } from './webdav-sync-alert';
