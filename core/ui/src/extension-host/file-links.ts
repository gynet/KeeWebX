import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { Storage } from 'storage';
import type { FileModel } from 'models/file-model';

// Recent cleanup and database details also work without the provider UI mounted.
// Never expose a writable handle to the pages that only display or forget a link.
export const fileLinks = Object.freeze({
    matches: (storage?: string | null) => storage === linkedFileStorage,
    name: (path: string) => Storage[linkedFileStorage].fileName(path),
    forget: (path: string, current: () => boolean) => Storage[linkedFileStorage].forget(path, current),
    downloaded(file: FileModel, db: FileModel['db'], data: ArrayBuffer) {
        if (!file.storage && db === file.db) Storage[linkedFileStorage].rememberRevision(db, data, 'downloaded');
    }
});
