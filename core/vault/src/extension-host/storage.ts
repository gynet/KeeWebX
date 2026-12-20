import { defineCoreExtensions, type PackagedExtension } from './registry';
import { StorageWebDav, webDavExtension } from '@keewebx/webdav/storage';
import { StorageLocalFile } from '@keewebx/linked-local-file/storage';
import { linkedFileExtension } from '@keewebx/linked-local-file/contract';
import type { StorageFactory } from 'storage/registry';

interface StorageExtension extends PackagedExtension<'storage'> {
    readonly providerId: string;
    readonly createAdapter: StorageFactory;
}

export const coreStorageExtensions = defineCoreExtensions([
    { ...webDavExtension, createAdapter: () => new StorageWebDav() },
    { ...linkedFileExtension, createAdapter: () => new StorageLocalFile() }
] as const satisfies readonly StorageExtension[]);

export function createCoreStorageAdapters() {
    type Extension = typeof coreStorageExtensions[number];
    type Adapters = { [Entry in Extension as Entry['providerId']]: ReturnType<Entry['createAdapter']> };
    const adapters = new Map<string, ReturnType<StorageFactory>>();
    const extensions: readonly StorageExtension[] = coreStorageExtensions;
    for (const { providerId, createAdapter } of extensions) {
        if (providerId === 'cache' || adapters.has(providerId)) {
            throw new Error(`Reserved or duplicate Core storage ID: ${providerId}`);
        }
        const adapter = createAdapter();
        if (adapter.name !== providerId) {
            throw new Error(`Core storage adapter has a mismatched ID: ${providerId}`);
        }
        adapters.set(providerId, adapter);
    }
    return Object.fromEntries(adapters) as Adapters;
}
