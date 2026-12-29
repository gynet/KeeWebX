import { useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { runtime } from './runtime';
import { state, type VaultState } from './store';
import type { SyncSelectionSource } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';

// A global pause keeps the vault's chosen sync method. Only releasing its
// per-device grants makes the browser copy available for a new file link.
function usesMesh(record: VaultState): boolean {
    return record.peers.some(peer => !peer.paused);
}

export const meshSelection: SyncSelectionSource = {
    async read(id) { return usesMesh(await state(id)); },
    subscribe(model, refresh) { return runtime(model).subscribeSelection(refresh); }
};

export async function checkLocalFileChange(model: AppModel, file: FileModel, linking: boolean,
    current: () => boolean) {
    const record = await state(file.id);
    const selected = usesMesh(record);
    if (!current() || (!selected && !record.copyGrants?.length)) return;
    if (linking && selected) throw Error('Stop syncing this vault before linking a local file.');
    // An older build may have linked a vault with grants still attached.
    // Unlinking must never silently reactivate them.
    await runtime(model).pauseVault(file);
}

export function PauseVaultSync({ model, file }: {
    model: AppModel; file: FileModel;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    async function pause() {
        if (busy) return;
        const name = vaultDisplayName(model, file);
        // Every entry point stops the entire vault, even if another tab
        // changed its destinations after the last report.
        const message = t('Stop syncing {} with all devices and storage destinations?', name) + '\n\n' +
            t('This cancels queued uploads and clears local storage receipts. Saved files, version history and your device list are kept.');
        if (!confirm(message)) return;
        setBusy(true);
        try { await runtime(model).pauseVault(file); }
        catch { setError(true); }
        finally { setBusy(false); }
    }
    return <>
        <button type="button" class="link" disabled={busy} onClick={() => void pause()}>
            {t('Stop syncing this vault')}
        </button>
        {error && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
    </>;
}
