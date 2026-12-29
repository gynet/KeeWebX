import type { AppModel } from 'models/app-model';
import { VaultApi } from 'comp/app/vault-api';
import { webDavRuntime } from '@keewebx/webdav';
import { linkedFileRuntime } from '@keewebx/linked-local-file';
import type { RemoteConnection } from './storage-contribution';

interface VaultCredentials {
    password: string;
    canOpen(): boolean;
    keyFileData?: string;
    keyFileName?: string;
}

// Bind once so the provider hooks and components stay stable across unlock and lock.
const remote = webDavRuntime;
const local = linkedFileRuntime;
export type StorageNotice = ReturnType<typeof remote.notices>[number];

export const vaultStorage = Object.freeze({
    remote, local,
    openRemote({ url, user, pass, auth }: RemoteConnection, credentials: VaultCredentials) {
        return VaultApi.openWebDav({ url, user, pass, auth, ...credentials });
    },
    notices: remote.notices,
    hasSaveNotice: remote.failed,
    Alert: remote.Alert,
    Effects({ model }: { model: AppModel }) {
        return <><local.Sync model={model} /><local.Notice model={model} /></>;
    }
});
