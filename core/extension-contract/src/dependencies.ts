import { ExtensionDataError } from './strict-json.js';
import { compareExtensionVersions, versionString } from './versions.js';

type Requirements = Readonly<Record<string, string>>;

/** Bundled extensions use exact SemVer or an inclusive minimum such as ">=0.2.0".
 * Compare package versions with SemVer precedence, ignoring build metadata.
 */
export interface ExtensionDependencies {
    readonly dependencies?: Requirements;
    readonly optionalDependencies?: Requirements;
    readonly provides?: readonly string[];
}

export interface ExtensionDescriptor extends ExtensionDependencies {
    readonly id: string;
    readonly packageVersion: string;
}

export type DependencyStatus = 'undeclared' | 'missing' | 'incompatible' | 'disabled' | 'blocked' | 'available';

export interface DependencyResolution {
    /** Active IDs in startup order. Required providers always precede their consumers. */
    readonly order: readonly string[];
    active(id: string): boolean;
    /** Report the provider's state independently of the consumer's enabled flag. */
    status(consumer: string, provider: string): DependencyStatus;
    /** This metadata check grants no runtime access to services or vaults. */
    provides(consumer: string, provider: string, capability: string): boolean;
}

function invalid(reason: string): never {
    throw new ExtensionDataError('schema', reason);
}

function record(value: unknown): asserts value is object {
    if (!value || typeof value !== 'object' ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
        invalid('Expected a plain extension descriptor or dependency map.');
    }
}

// Reading metadata must never invoke a getter on a manifest or its dependency maps.
function field(input: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) invalid('Expected an own data field.');
    return descriptor.value;
}

function coreId(id: unknown): string {
    if (typeof id !== 'string' || !/^core(?:\.[a-z][a-z0-9-]*)+$/.test(id)) {
        invalid('Expected a bundled extension ID.');
    }
    return id;
}

function requirements(value: unknown): Requirements {
    record(value);
    const result: Record<string, string> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
        const id = coreId(key);
        const range = field(value, id);
        if (typeof range !== 'string') invalid('Expected a dependency version.');
        versionString(range.startsWith('>=') ? range.slice(2) : range);
        result[id] = range;
    }
    return Object.freeze(result);
}

function capabilities(value: unknown): readonly string[] {
    if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) {
        invalid('Expected a list of capabilities.');
    }
    const result = new Set<string>();
    for (let i = 0; i < value.length; i++) {
        const name = field(value, String(i));
        if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(name)) {
            invalid('Expected a namespaced capability.');
        }
        if (result.has(name)) invalid('Duplicate capability.');
        result.add(name);
    }
    return Object.freeze([...result]);
}

/** Snapshot only dependency declarations. Ignore unrelated panel metadata and callbacks. */
export function dependencyMetadata<T extends object>(input: T & ExtensionDependencies): ExtensionDependencies {
    record(input);
    const required = 'dependencies' in input ? requirements(field(input, 'dependencies')) : undefined;
    const optional = 'optionalDependencies' in input ? requirements(field(input, 'optionalDependencies')) : undefined;
    const provides = 'provides' in input ? capabilities(field(input, 'provides')) : undefined;
    if (required && optional && Object.keys(required).some(id => optional[id])) {
        invalid('A dependency cannot be both required and optional.');
    }
    return Object.freeze({
        ...(required && { dependencies: required }),
        ...(optional && { optionalDependencies: optional }),
        ...(provides && { provides })
    });
}

function matches(version: string, range: string) {
    return range.startsWith('>=') ? compareExtensionVersions(version, range.slice(2)) >= 0 :
        compareExtensionVersions(version, range) === 0;
}

/** Resolve one immutable snapshot. Recompute it after an enablement or package change.
 * An unavailable optional provider affects only the feature that requests it.
 */
export function resolveDependencies(extensions: readonly ExtensionDescriptor[],
    enabled: (id: string) => boolean = () => true): DependencyResolution {
    const entries = new Map<string, ExtensionDescriptor>();
    for (const input of extensions) {
        record(input);
        const id = coreId(field(input, 'id'));
        if (entries.has(id)) invalid('Duplicate extension ID.');
        const entry = { id, packageVersion: versionString(field(input, 'packageVersion')), ...dependencyMetadata(input) };
        if (entry.optionalDependencies?.[id]) invalid('An extension cannot optionally depend on itself.');
        entries.set(id, entry);
    }

    const disabled = new Set([...entries.keys()].filter(id => enabled(id) !== true));
    const active = new Set<string>();
    function status(consumer: string, provider: string): DependencyStatus {
        const entry = entries.get(consumer);
        const range = entry?.dependencies?.[provider] ?? entry?.optionalDependencies?.[provider];
        if (!range) return 'undeclared';
        const target = entries.get(provider);
        if (!target) return 'missing';
        if (!matches(target.packageVersion, range)) return 'incompatible';
        if (disabled.has(provider)) return 'disabled';
        return active.has(provider) ? 'available' : 'blocked';
    }

    // First resolve only required edges. Missing, disabled, incompatible and
    // transitively blocked providers cannot participate in startup ordering.
    const waiting = new Map([...entries].filter(([id]) => !disabled.has(id)));
    while (waiting.size) {
        const count = waiting.size;
        for (const [id, entry] of waiting) {
            if (Object.keys(entry.dependencies ?? {}).every(key => status(id, key) === 'available')) {
                active.add(id);
                waiting.delete(id);
            }
        }
        if (waiting.size === count) break; // Required cycles and their dependents stay blocked.
    }

    // Prefer available optional providers first. Break optional cycles in
    // registration order without ever skipping a required edge.
    const pending = new Map([...entries].filter(([id]) => active.has(id)));
    const order: string[] = [];
    while (pending.size) {
        let next: string | undefined;
        for (const [id, entry] of pending) {
            if (Object.keys(entry.dependencies ?? {}).some(key => pending.has(key))) continue;
            next ??= id;
            const waits = Object.keys(entry.optionalDependencies ?? {})
                .some(key => pending.has(key) && status(id, key) === 'available');
            if (!waits) {
                next = id;
                break;
            }
        }
        if (!next) invalid('Unresolved required dependencies.');
        order.push(next);
        pending.delete(next);
    }

    return Object.freeze({
        order: Object.freeze(order),
        active: (id: string) => active.has(id),
        status,
        provides: (consumer: string, provider: string, capability: string) =>
            active.has(consumer) && status(consumer, provider) === 'available' &&
            entries.get(provider)?.provides?.includes(capability) === true
    });
}
