import manifest from './package.json';

// Metadata is safe to resolve before loading the Mesh runtime.
export const meshExtension = {
    id: 'core.mesh',
    name: 'Mesh',
    kind: 'sync',
    packageVersion: manifest.version,
    provides: ['mesh.identity', 'mesh.transport', 'mesh.membership']
} as const;
