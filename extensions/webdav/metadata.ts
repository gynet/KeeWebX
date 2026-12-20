import manifest from './package.json';

export const webDavExtension = Object.freeze({
    id: 'core.storage.webdav',
    kind: 'storage',
    name: 'WebDAV',
    providerId: 'webdav',
    packageVersion: manifest.version
} as const);
