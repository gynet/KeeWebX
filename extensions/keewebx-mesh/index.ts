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
import manifest from './package.json';

// Resolve the panel synchronously on first use. Standalone HTML cannot fetch chunks.
declare function require(module: './settings'): typeof import('./settings');
export const createContribution = (bindSelection: BindSyncSelection) => ({
    apiVersion: 1,
    extension: {
        id: 'core.mesh', name: 'Mesh', kind: 'sync', packageVersion: manifest.version,
        provides: ['mesh.identity', 'mesh.transport', 'mesh.membership']
    },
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
    canAccessDevices,
    refresh: model => runtime(model).refresh(),
    acceptCopy: (model, file, source, bytes) => runtime(model).acceptCopy(file, source, bytes),
    useWithdrawnCopies,
    useSelection: bindSelection(meshSelection),
    beforeLink: checkLocalFileChange,
    beforeRemoval: queueRemovals
} satisfies SyncContribution);
