import manifest from './package.json';

export const linkedFileStorage = 'local-file';
export const linkedFileExtension = Object.freeze({
    id: 'core.storage.local-file',
    kind: 'storage',
    name: 'Linked local file',
    providerId: linkedFileStorage,
    packageVersion: manifest.version
} as const);

export const linkedFileConflict = 'The linked file changed outside KeeWebX.';
export const linkedFilePermission = 'Allow access to the linked file to continue.';
export const linkedFileMissing = 'The linked file cannot be found. Check its original location.';
export const linkedFileIdentity = 'The linked file now contains a different database.';
export const linkedFileChangedDuringSave = 'The linked file changed during saving. Check it before retrying.';
