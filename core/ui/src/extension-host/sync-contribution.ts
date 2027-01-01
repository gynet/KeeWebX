import { createContext, type ComponentType } from 'preact';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { defineCoreExtensions, type CoreExtension, type PackagedExtension } from 'vault/extension-host/registry';
import type { SyncStatus } from 'ui-kit/sync-status';
import type { SyncDependencyState } from './dependency-contract';
import type { PanelContribution } from './panel-contribution';

export type { AutofillLink, AutofillHost, ConnectVaultBinding } from './connect-host';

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

/** A one-shot destination in an already open vault. Names need not be unique. */
export interface SyncVaultTarget {
    readonly fileId: string;
    readonly section: 'sharing' | 'history';
}

/** Only presentation data leaves the provider. Hidden vaults keep their
 * indicators up to date without mounting a second report or dialog. */
export interface SyncIndicator {
    readonly status: SyncStatus;
    readonly label: string;
}

export type SyncStatusProps = Vault & {
    active: boolean;
    onIndicator(file: FileModel, indicator: SyncIndicator | undefined): void;
    onOpen?(trigger: HTMLButtonElement, target: SyncVaultTarget): void;
};

/** Connect owns the session. Mesh only offers the action while it is available. */
export interface BrowserPairAction {
    disabled: boolean;
    accepts(request: string): boolean;
    /** Receive a previous-generation browser request only. */
    start(event: Event, request: string): boolean;
    readonly origin: string;
    /** Optional site policy for a signed declaration shown in the pairing review. */
    acceptsSite?(origin: string): boolean;
    verify(networkId: string, ownerKey: string, clientKey: string): Promise<void>;
    /** Register a restricted key after mutual consent. Send its directory only after both receipts. */
    register(secret: string, networkId: string, ownerKey: string, clientKey: string, current: () => boolean,
        origin: string): Promise<() => void>;
}
export interface BrowserDirectoryState {
    paired: number;
    pairing: boolean;
    unavailable: boolean;
}
export interface AutofillPanelProps {
    registerPairing?(action: BrowserPairAction | undefined): void;
    file?: FileModel;
    readOnly?: boolean;
    /** In a collapsed vault row, show access status without any editing controls. */
    compact?: boolean;
    /** Display hints for the browser view. The host rechecks ownership on every change. */
    vaults?: readonly { file: FileModel; owned: boolean }[];
    /** Presentation only. No client keys or sync membership cross this boundary. */
    directory?(state?: BrowserDirectoryState): void;
    busy?(active: boolean): void;
    suspended?: boolean;
}
/** Navigation only. Mesh cannot change either Connect preference. */
export interface ConnectOptIn {
    readonly disabled: 'connections' | 'autofill' | 'both';
    openSettings(): void;
}
export type SyncSettingsProps = Workspace & {
    connectOptIn?: ConnectOptIn;
    autofill?: (props: AutofillPanelProps) => import('preact').ComponentChildren;
    onManageLocalFile(): void;
    versionLabel: string;
    target?: SyncVaultTarget;
};

/** Only consulted for an unlocked vault. The host owns lock-screen storage checks. */
export interface SyncSelectionSource {
    read(id: string): Promise<boolean>;
    subscribe(model: AppModel, refresh: () => void): () => void;
}

export type BindSyncSelection = (source: SyncSelectionSource) => SyncContribution['useSelection'];

// Internal contract for trusted, bundled UI. The public SDK never receives app models.
export interface SyncContribution<Id extends CoreExtension['id'] = CoreExtension['id']> extends PanelContribution<
    SyncSettingsProps, PackagedExtension<'sync'> & { readonly id: Id }
> {
    Notice: ComponentType<Workspace>;
    /** A compatibility shortcut can open the same provider without registering a second runtime. */
    LegacyEntry?: ComponentType<Workspace & { onOpen(trigger: HTMLButtonElement): void }>;
    Conflicts: ComponentType<Workspace>;
    Status: ComponentType<SyncStatusProps>;
    Pause: ComponentType<Vault>;
    /** Mount only at the app root. Own the runtime until the workspace unmounts. */
    useLifecycle(model: AppModel): boolean;
    /** Observe the enabled flag without starting another runtime. */
    useEnabled(model: AppModel): boolean;
    /** Older sync contributions may omit both dependency hooks. */
    useDependency?(model: AppModel): SyncDependencyState;
    readDependency?(model: AppModel): SyncDependencyState;
    /** Direct browser enrollment and autofill only. Vault access is a separate grant. */
    openAutofill?(model: AppModel, signal: AbortSignal): Promise<import('./connect-host').AutofillHost>;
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
    if (provider.LegacyEntry !== undefined && typeof provider.LegacyEntry !== 'function') {
        throw Error('Invalid sync contribution slot: LegacyEntry');
    }
    if (provider.useDependency !== undefined || provider.readDependency !== undefined) {
        for (const slot of ['useDependency', 'readDependency'] as const) {
            if (typeof provider[slot] !== 'function') throw Error(`Invalid sync contribution slot: ${slot}`);
        }
    }
    if (provider.openAutofill !== undefined && typeof provider.openAutofill !== 'function') {
        throw Error('Invalid sync contribution slot: openAutofill');
    }
    for (const slot of slots) {
        if (typeof provider[slot] !== 'function') throw Error(`Invalid sync contribution slot: ${slot}`);
    }
    defineCoreExtensions([extension]);
    return Object.freeze(provider);
}
