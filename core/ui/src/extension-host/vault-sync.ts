import { bindSyncSelection, hasSyncRecord, useReservedStorage } from './sync-history';
import { registerSyncContribution, type SyncContribution } from './sync-contribution';

export type { ConnectNetwork, ConnectTransport } from '@keewebx/mesh-extension';

declare const __KW_DEVICE_SYNC__: boolean;
declare function require(module: '@keewebx/mesh-extension'): typeof import('@keewebx/mesh-extension');

// Resolve once, before rendering. Hook order never changes when sync is paused.
// The compile-time branch keeps the entire provider out of a local-only build.
export const syncExtensionId = 'core.mesh';
export const vaultSync = typeof __KW_DEVICE_SYNC__ === 'undefined' || __KW_DEVICE_SYNC__
    ? registerSyncContribution(syncExtensionId, require('@keewebx/mesh-extension').createContribution(bindSyncSelection))
    : undefined;

const hidden = () => null;
export const VaultSyncNotice = vaultSync?.Notice ?? hidden;
export const VaultSyncConflicts = vaultSync?.Conflicts ?? hidden;
export const VaultDeviceStatus = vaultSync?.Status ?? hidden;
export const PauseVaultSync = vaultSync?.Pause ?? hidden;
export const useVaultSync = vaultSync?.useLifecycle ?? (() => false);
export const useVaultSyncEnabled = vaultSync?.useEnabled ?? (() => false);
const noWithdrawals = { ids: new Set<string>(), loading: false, error: false };
export const useWithdrawnCopies = vaultSync?.useWithdrawnCopies ?? (() => noWithdrawals);
export const useDeviceSelection = vaultSync?.useSelection ?? useReservedStorage;

export const checkLocalFileChange: SyncContribution['beforeLink'] = vaultSync?.beforeLink ??
    (async (_model, file) => {
        if (await hasSyncRecord(file.id)) {
            throw Error('Open this vault in a build with Mesh to change its storage.');
        }
    });
