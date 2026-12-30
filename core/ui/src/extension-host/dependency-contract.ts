// Lightweight types for bundled adapters. Resolving a dependency must never
// require importing views, editor models, storage or the other extension.
export type { DependencyResolution, ExtensionDependencies } from 'extension-contract/dependencies';

/** Live provider generation. It never conveys a vault permission or a device key. */
export interface SyncDependencyState {
    readonly enabled: boolean;
    readonly joined: boolean;
    readonly checking?: boolean;
    /** An unreadable membership cannot establish whether the user has joined. */
    readonly unavailable?: boolean;
    readonly signal?: AbortSignal;
}
