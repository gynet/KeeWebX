import type { BindSyncSelection, SyncContribution } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { runtime, useMesh, useMeshEnabled, useMeshDependency, readMeshDependency } from './runtime';
import { useWithdrawnCopies } from './withdrawn-copies';
import { canAccessDevices } from './host';
import { queueRemovals } from './store';
import { checkLocalFileChange, meshSelection, PauseVaultSync } from './vault-sync-method';
import { MeshNotice, VaultDeviceStatus } from './vault-status';
import { MeshConflicts } from './conflicts';
import { LegacyDeviceSyncEntry } from './legacy-entry';
import { meshExtension } from './descriptor';

export type { Network as ConnectNetwork, PairTransport as ConnectTransport } from '@keewebx/p2p/transport';

// Resolve the panel synchronously on first use. Standalone HTML cannot fetch chunks.
declare const __KW_CONNECT_MESH_BETA__: boolean;
declare function require(module: './autofill-host'): typeof import('./autofill-host');
declare function require(module: './connect-host'): typeof import('./connect-host');
declare function require(module: './settings'): typeof import('./settings');
export const createContribution = (bindSelection: BindSyncSelection) => ({
    apiVersion: 1,
    extension: meshExtension,
    icon: 'sync-alt',
    listingTitle: 'Mesh (Beta)',
    presentation: 'page',
    describe: () => t('Your vaults stay on your devices. Create or join a private Mesh to sync encrypted vaults without third-party storage.'),
    getSettings() { return require('./settings').MeshSettings; },
    Notice: MeshNotice,
    LegacyEntry: LegacyDeviceSyncEntry,
    Conflicts: MeshConflicts,
    Status: VaultDeviceStatus,
    Pause: PauseVaultSync,
    useLifecycle: useMesh,
    useEnabled: useMeshEnabled,
    useDependency: useMeshDependency,
    readDependency: readMeshDependency,
    ...(typeof __KW_CONNECT_MESH_BETA__ !== 'undefined' && __KW_CONNECT_MESH_BETA__ && {
        openAutofill: (model, signal) => require('./autofill-host').openAutofill(model, signal),
        listConnectVaults: model => require('./connect-host').listConnectVaults(model),
        openConnect: (model, file, signal) => require('./connect-host').openConnect(model, file, signal)
    } satisfies Pick<SyncContribution, 'openAutofill' | 'listConnectVaults' | 'openConnect'>),
    canAccessDevices,
    refresh: model => runtime(model).refresh(),
    acceptCopy: (model, file, source, bytes) => runtime(model).acceptCopy(file, source, bytes),
    useWithdrawnCopies,
    useSelection: bindSelection(meshSelection),
    beforeLink: checkLocalFileChange,
    beforeRemoval: queueRemovals
} satisfies SyncContribution);
