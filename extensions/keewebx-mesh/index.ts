import type { SyncContribution } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { runtime, useMesh, useMeshEnabled } from './runtime';
import { useWithdrawnCopies } from './withdrawn-copies';
import { canPairDevice } from './host';
import { queueRemovals } from './store';
import { checkLocalFileChange, PauseVaultSync, useDeviceSelection } from './vault-sync-method';
import { MeshNotice, VaultDeviceStatus } from './vault-status';
import { MeshConflicts } from './conflicts';
import manifest from './package.json';

// Resolve the panel synchronously on first use. Standalone HTML cannot fetch chunks.
declare function require(module: './settings'): typeof import('./settings');
export const contribution = {
    apiVersion: 1,
    extension: { id: 'core.device-sync', name: 'Mesh', kind: 'sync', packageVersion: manifest.version },
    icon: 'sync-alt',
    listingTitle: 'Mesh · Private Device Network',
    presentation: 'page',
    describe: () => t('Your vaults stay on your devices. Create or join a private Mesh to sync encrypted vaults without third-party storage.'),
    getSettings() { return require('./settings').MeshSettings; },
    Notice: MeshNotice,
    Conflicts: MeshConflicts,
    Status: VaultDeviceStatus,
    Pause: PauseVaultSync,
    useLifecycle: useMesh,
    useEnabled: useMeshEnabled,
    canPair: canPairDevice,
    refresh: model => runtime(model).refresh(),
    acceptCopy: (model, file, source, bytes) => runtime(model).acceptCopy(file, source, bytes),
    useWithdrawnCopies,
    useSelection: useDeviceSelection,
    beforeLink: checkLocalFileChange,
    beforeRemoval: queueRemovals
} satisfies SyncContribution;
