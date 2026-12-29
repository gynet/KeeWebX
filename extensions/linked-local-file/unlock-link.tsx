import { useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { Storage } from 'storage';
import type { LinkedStorage, LinkUnlockOptions } from 'app/extension-host/storage-contribution';
import { useDeviceSelection, vaultSync } from 'app/extension-host/vault-sync';
import { confirmDatabasePassword } from 'app/confirm-database-password';
import { t } from 'app/i18n';
import { linkedFileIdentity, linkedFileMissing, linkedFilePermission, linkedFileStorage } from './contract';
import type { LocalFileDestination } from './storage';
import { LinkedFileSync } from './linked-file-sync';
import {
    canLinkLocalFile, changeLocalFileLink, LocalFileCheckbox, localFileChangeGuard, LocalFileLink,
    LocalFileLinkNotice, reportLocalFileLinkFailure, selectLocalFile
} from './local-file-link';

function useUnlockLink(model: AppModel, { candidate, id, busy, readingKey, mounted, admission, canContinue }: LinkUnlockOptions) {
    const destination = useRef<LocalFileDestination>(undefined);
    const clearDestination = () => {
        if (destination.current) Storage[linkedFileStorage].abandon(destination.current.id);
        destination.current = undefined;
    };
    const [choosingLocalFile, setChoosingLocalFile] = useState(false);
    const [destinationName, setDestinationName] = useState('');
    const [destinationError, setDestinationError] = useState('');
    const localCandidate = candidate && canLinkLocalFile(model);
    const syncHistory = useDeviceSelection(model, localCandidate ? id : undefined, true);
    const localLinkAvailable = localCandidate && syncHistory === false;
    const chooseDestination = async (checked: boolean) => {
        if (busy || choosingLocalFile || !admission() || !localLinkAvailable) return;
        clearDestination();
        setDestinationName('');
        setDestinationError('');
        if (!checked) return;
        const access = getSessionAccess(model), epoch = access.epoch;
        const current = () => admission() && access.state === 'open' && access.isCurrent(epoch) && canLinkLocalFile(model);
        setChoosingLocalFile(true);
        try {
            const selected = await selectLocalFile(model, current);
            if (!current()) {
                Storage[linkedFileStorage].abandon(selected.id);
                return;
            }
            destination.current = selected;
            setDestinationName(selected.name);
        } catch (error) {
            if (current() && !(error instanceof DOMException && error.name === 'AbortError')) {
                setDestinationError(t(error instanceof Error ? error.message : String(error)));
            }
        } finally {
            if (mounted()) setChoosingLocalFile(false);
        }
    };

    const finish = async (file: FileModel, current: () => boolean) => {
        const target = destination.current;
        if (!target) return;
        try {
            const canLink = localFileChangeGuard(model, file, () => canContinue() && canLinkLocalFile(model));
            if (confirmDatabasePassword(model, file, canLink)) await changeLocalFileLink(model, file, target, canLink);
        } catch (error) {
            if (current()) reportLocalFileLinkFailure(file, error);
        } finally {
            clearDestination();
        }
    };

    return {
        choosing: choosingLocalFile,
        get selected() { return !!destination.current; },
        clear: clearDestination,
        finish,
        controls: <>
            {syncHistory && <p class="unlock-card__help">{vaultSync ? t('Manage this vault’s sync method after unlocking.') :
                t('Open this vault in a build with Mesh to change its storage.')}</p>}
            {localLinkAvailable && <LocalFileCheckbox checked={!!destinationName} disabled={busy || readingKey}
                progress={choosingLocalFile ? t('Selecting file…') : undefined}
                onChange={checked => void chooseDestination(checked)} error={destinationError}
                description={destinationName ? t('After unlocking, save changes to {}.', destinationName) : t('Select the same KDBX file to save changes directly to it.')} />}
        </>
    };
}

export const linkedFileRuntime: LinkedStorage = {
    id: linkedFileStorage,
    Link: LocalFileLink,
    Sync: LinkedFileSync,
    Notice: LocalFileLinkNotice,
    useUnlock: useUnlockLink,
    matchingLink(model, data) {
        const links = model.fileInfos.filter(info => info.storage === linkedFileStorage && !!info.rev);
        return Storage[linkedFileStorage].matchingLink(data, links);
    },
    async requireAccess(path) {
        if (!await Storage[linkedFileStorage].requestAccess(path)) throw new Error(linkedFilePermission);
    },
    accessError(message) {
        const reason = [linkedFilePermission, linkedFileMissing, linkedFileIdentity].find(value => message.includes(value));
        return reason ? t(reason) : undefined;
    }
};
