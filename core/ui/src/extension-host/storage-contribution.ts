import type { ComponentChildren, ComponentType } from 'preact';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { BrowserAuth } from '@keewebx/browser-auth';

type Workspace = { model: AppModel };
type Vault = Workspace & { file: FileModel };

// A server login is separate from the master password and key file.
// The latter are only ever passed to the host's vault API.
export interface RemoteConnection {
    url: string;
    user: string;
    pass: string;
    auth?: BrowserAuth;
}

export interface RemoteUnlockOptions {
    connection?: RemoteConnection;
    recent?: { path?: string | null; auth?: unknown };
    busy: boolean;
    error: string;
    canCheck(): boolean;
    edit(url: string, auth?: BrowserAuth): void;
}

/** Internal contributions for trusted bundled storage providers, never directory packages. */
export interface RemoteStorage<Notice> {
    readonly id: string;
    readonly action: { id: string; icon: string; label(): string };
    location(path?: string | null): string;
    Form: ComponentType<{
        initialUrl?: string;
        initialAuth?: BrowserAuth;
        canCheck(): boolean;
        onNext(connection: RemoteConnection): void;
    }>;
    useUnlock(options: RemoteUnlockOptions): {
        actions: ComponentChildren;
        dialog: ComponentChildren;
        describeError(message: string): string | undefined;
        setFailure(error?: unknown): void;
    };
    SaveAs: ComponentType<Vault>;
    failed(file: FileModel): boolean;
    notices(model: AppModel, includeTimedOut?: boolean): Notice[];
    Alert: ComponentType<{ notices: readonly Notice[]; model?: AppModel }>;
}

export interface LinkUnlockOptions {
    candidate: boolean;
    id?: string;
    busy: boolean;
    readingKey: boolean;
    mounted(): boolean;
    admission(): boolean;
    /** Publication can unmount the card before the authorized write-back completes. */
    canContinue(): boolean;
}

export interface LinkedStorage {
    readonly id: string;
    Link: ComponentType<Vault & { showDeviceStatus?: boolean }>;
    Sync: ComponentType<Workspace>;
    Notice: ComponentType<Workspace>;
    matchingLink(model: AppModel, data: ArrayBuffer): Promise<string | undefined>;
    requireAccess(path: string): Promise<void>;
    accessError(message: string): string | undefined;
    useUnlock(model: AppModel, options: LinkUnlockOptions): {
        choosing: boolean;
        selected: boolean;
        controls: ComponentChildren;
        clear(): void;
        finish(file: FileModel, current: () => boolean): Promise<void>;
    };
}
