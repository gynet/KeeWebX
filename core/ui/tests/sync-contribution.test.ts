import { expect, mock, test } from 'bun:test';
import { registerSyncContribution, type SyncContribution } from '../src/extension-host/sync-contribution';

mock.module('storage', () => ({ Storage: {} }));
const host = await import('../src/extension-host/vault-sync');
const provider = host.vaultSync!;

test('the app binds the bundled provider through one stable set of hooks and UI slots', () => {
    expect(provider.extension.id).toBe('core.mesh');
    expect(provider.extension.name).toBe('Mesh');
    expect(provider.icon).toBe('mesh');
    expect(provider.listingTitle).toBe('Mesh (Beta)');
    expect(provider.apiVersion).toBe(1);
    expect(Object.isFrozen(provider)).toBe(true);
    expect(Object.isFrozen(provider.extension)).toBe(true);
    expect(typeof provider.canAccessDevices).toBe('function');
    expect(host.useVaultSync).toBe(provider.useLifecycle);
    expect(host.useVaultSyncEnabled).toBe(provider.useEnabled);
    expect(host.VaultSyncNotice).toBe(provider.Notice);
    expect(host.VaultSyncConflicts).toBe(provider.Conflicts);
    expect(host.VaultDeviceStatus).toBe(provider.Status);
    expect(host.PauseVaultSync).toBe(provider.Pause);
    expect(host.useWithdrawnCopies).toBe(provider.useWithdrawnCopies);
    expect(host.useDeviceSelection).toBe(provider.useSelection);
    expect(host.checkLocalFileChange).toBe(provider.beforeLink);
});

test('registration neither starts a runtime nor loads the settings panel', () => {
    const getSettings = mock(() => () => null);
    const useLifecycle = mock(() => false);
    const registered = registerSyncContribution('core.example', {
        ...provider, extension: { ...provider.extension, id: 'core.example', name: 'Example' },
        getSettings, useLifecycle
    });
    expect(getSettings).not.toHaveBeenCalled();
    expect(useLifecycle).not.toHaveBeenCalled();
    registered.getSettings();
    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(useLifecycle).not.toHaveBeenCalled();
});

test('the host rejects incompatible versions, mismatched routes and incomplete providers', () => {
    // Exercise invalid module exports even though the built-in also has a compile-time contract.
    const register = (changes: Record<string, unknown>) => registerSyncContribution(
        host.syncExtensionId, { ...provider, ...changes } as SyncContribution<typeof host.syncExtensionId>
    );
    expect(() => register({ apiVersion: 2 })).toThrow('version');
    for (const changes of [{ kind: 'theme' }, { id: 'core.device-sync' }, { id: 'core.other' }, { name: '  ' }]) {
        expect(() => register({ extension: { ...provider.extension, ...changes } })).toThrow('metadata');
    }
    expect(register({ LegacyEntry: undefined }).LegacyEntry).toBeUndefined();
    expect(() => register({ LegacyEntry: true })).toThrow('LegacyEntry');
    for (const [name, value] of Object.entries(provider)) {
        if (name === 'LegacyEntry') continue;
        if (typeof value === 'function') expect(() => register({ [name]: undefined })).toThrow(name);
    }
});

test('legacy sync providers may omit both access hooks but never one or a non-function', () => {
    const register = (changes: Record<string, unknown>) => registerSyncContribution(
        host.syncExtensionId, { ...provider, ...changes } as SyncContribution<typeof host.syncExtensionId>
    );
    expect(register({ useDependency: undefined, readDependency: undefined }).useDependency).toBeUndefined();
    expect(() => register({ useDependency: true })).toThrow('useDependency');
    expect(() => register({ readDependency: false })).toThrow('readDependency');
    expect(provider.extension.provides).toEqual(['mesh.identity', 'mesh.transport', 'mesh.membership']);
});
