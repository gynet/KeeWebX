import type { PanelContribution } from 'app/extension-host/panel-contribution';
import type { AppModel } from 'models/app-model';
import { t } from 'app/i18n';
import { linkedFileExtension } from './contract';
import { canLinkLocalFile } from './local-file-link';
import { LinkedLocalFileSettings } from './local-file-settings';

export const linkedFilePanel = {
    apiVersion: 1,
    extension: linkedFileExtension,
    icon: 'file-lock',
    shortcut: { section: 'saving', label: 'Linked local file' },
    describe: model => t(canLinkLocalFile(model) ? 'Save back to a file you select' : 'Unavailable'),
    getSettings: () => LinkedLocalFileSettings
} as const satisfies PanelContribution<{ model: AppModel }>;

export { LinkedFileSync } from './linked-file-sync';
export { LocalFileCheckbox, LocalFileLink, LocalFileLinkNotice, changeLocalFileLink, localFileChangeGuard, reportLocalFileLinkFailure, selectLocalFile } from './local-file-link';
export { canLinkLocalFile, LinkedLocalFileSettings };
