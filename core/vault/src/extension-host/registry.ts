export const coreExtensionKinds = ['theme', 'language', 'connect', 'storage', 'authentication', 'sync'] as const;
export type CoreExtensionKind = typeof coreExtensionKinds[number];

export interface CoreExtension<Kind extends CoreExtensionKind = CoreExtensionKind> {
    readonly id: `core.${string}`;
    readonly kind: Kind;
    readonly name: string;
}

/** Displayed releases are independent of protocol and host versions. */
export interface PackagedExtension<Kind extends CoreExtensionKind = CoreExtensionKind> extends CoreExtension<Kind> {
    readonly packageVersion: string;
}

/** Core extensions are declared by the build. Validate the complete list before using it. */
export function defineCoreExtensions<const Extensions extends readonly CoreExtension[]>(
    extensions: Extensions
): Readonly<Extensions> {
    const ids = new Set<string>();
    for (const { id } of extensions) {
        if (!/^core(?:\.[a-z][a-z0-9-]*)+$/.test(id)) {
            throw new Error(`Invalid Core extension ID: ${id}`);
        }
        if (ids.has(id)) throw new Error(`Duplicate Core extension: ${id}`);
        ids.add(id);
    }
    for (const extension of extensions) Object.freeze(extension);
    return Object.freeze(extensions);
}
