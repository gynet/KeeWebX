import { createContext, type ComponentType } from 'preact';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { defineCoreExtensions, type CoreExtension, type PackagedExtension } from 'vault/extension-host/registry';
import type { PanelContribution } from './panel-contribution';

export interface ReceivedVault {
    source: { id: string; owner: string };
    name: string;
    bytes: ArrayBuffer;
}

// The host owns vault selection and unlocking. Without an incoming copy,
// return to the saved vaults picker without importing or replacing anything.
export const OpenVault = createContext<((copy?: ReceivedVault) => void) | undefined>(undefined);

type Workspace = { model: AppModel };
type Vault = Workspace & { file: FileModel };

// Internal contract for trusted, bundled UI. The public SDK never receives app models.
export interface SyncContribution<Id extends CoreExtension['id'] = CoreExtension['id']> extends PanelContribution<
    Workspace & { onManageLocalFile(): void; versionLabel: string }, PackagedExtension<'sync'> & { readonly id: Id }
> {
    Notice: ComponentType<Workspace>;
    Conflicts: ComponentType<Workspace>;
    Status: ComponentType<Vault>;
    Pause: ComponentType<Vault>;
    /** Mount only at the app root. Own the runtime until the workspace unmounts. */
    useLifecycle(model: AppModel): boolean;
    /** Observe the enabled flag without starting another runtime. */
    useEnabled(model: AppModel): boolean;
    /** Access to the directory is independent of vault locks and invitation rights. */
    canAccessDevices(model: AppModel): boolean;
    refresh(model: AppModel): void;
    acceptCopy(model: AppModel, file: FileModel, source: ReceivedVault['source'], bytes: ArrayBuffer): Promise<void>;
    /** Received copies retired by their source belong in the provider's recovery view. */
    useWithdrawnCopies(model: AppModel): { ids: ReadonlySet<string>; loading: boolean; error: boolean };
    useSelection(model: AppModel, id?: string, locked?: boolean): boolean | 'error' | undefined;
    beforeLink(model: AppModel, file: FileModel, linking: boolean, current: () => boolean): Promise<void>;
    beforeRemoval(store: IDBObjectStore, id: string): void;
}

const slots = [
    'describe', 'getSettings', 'Notice', 'Conflicts', 'Status', 'Pause',
    'useLifecycle', 'useEnabled', 'canAccessDevices', 'refresh', 'acceptCopy',
    'useWithdrawnCopies', 'useSelection', 'beforeLink', 'beforeRemoval'
] as const satisfies readonly (keyof SyncContribution)[];

/** Validate once before rendering. Never load the settings panel during registration. */
export function registerSyncContribution<Id extends CoreExtension['id']>(
    id: Id, provider: SyncContribution<NoInfer<Id>>
): Readonly<SyncContribution<Id>> {
    if (provider?.apiVersion !== 1) throw Error('Unsupported sync contribution API version');
    const { extension } = provider;
    if (extension?.kind !== 'sync' || extension.id !== id || typeof extension.name !== 'string' || !extension.name.trim()) {
        throw Error('Invalid sync contribution metadata');
    }
    for (const slot of slots) {
        if (typeof provider[slot] !== 'function') throw Error(`Invalid sync contribution slot: ${slot}`);
    }
    defineCoreExtensions([extension]);
    return Object.freeze(provider);
}
