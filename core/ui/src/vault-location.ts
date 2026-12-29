import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { fileLinks } from './extension-host/file-links';
import { t } from './i18n';

export function localVaultLocation(storage: string | null): string | undefined {
    if (fileLinks.matches(storage)) return t('Linked local file');
    if (!storage) return t('Browser storage');
}

export function vaultLocationIcon(storage: string | null): string {
    if (fileLinks.matches(storage)) return 'file-lock';
    if (!storage) return 'browser';
    return storage === 'webdav' ? 'cloud' : 'file';
}

export function vaultDisplayName(model: AppModel, file: FileModel): string {
    return model.files.filter(candidate => candidate.name === file.name).length > 1
        ? t('{} (vault {})', file.name, String(model.files.indexOf(file) + 1)) : file.name;
}
