import type { ExtensionDependencies, DependencyResolution } from 'app/extension-host/panel-contribution';
import type { SyncDependencyState } from 'app/extension-host/sync-contribution';
import type { PackagedExtension } from 'vault/extension-host/registry';
import manifest from '../package.json';

const provider = 'core.mesh';
const capabilities = ['mesh.identity', 'mesh.transport', 'mesh.membership'] as const;

export const coreConnectExtension = {
    id: 'core.connect',
    name: 'KeeWebX Connect',
    packageVersion: manifest.version,
    kind: 'connect',
    optionalDependencies: { [provider]: '>=0.2.0' }
} as const satisfies PackagedExtension<'connect'> & ExtensionDependencies;

export type ConnectMeshAccess =
    | { readonly status: 'ready'; readonly signal: AbortSignal }
    | { readonly status: 'missing' | 'incompatible' | 'disabled' | 'blocked' | 'checking' | 'not-joined' };

/** A live network generation only. Every fill still requires a separate client identity,
 * an authorized unlocked vault and an interactive decision.
 */
export function connectMeshAccess(graph: DependencyResolution, state?: SyncDependencyState): ConnectMeshAccess {
    const consumer = coreConnectExtension.id;
    const status = graph.status(consumer, provider);
    if (status !== 'available') return { status: status === 'undeclared' ? 'blocked' : status };
    if (!graph.active(consumer)) return { status: 'blocked' };
    if (!state || !capabilities.every(name => graph.provides(consumer, provider, name))) {
        return { status: 'incompatible' };
    }
    if (!state.enabled) return { status: 'disabled' };
    if (state.unavailable) return { status: 'blocked' };
    if (state.checking) return { status: 'checking' };
    if (!state.joined) return { status: 'not-joined' };
    if (!state.signal || state.signal.aborted) return { status: 'blocked' };
    return Object.freeze({ status: 'ready', signal: state.signal });
}

export function requireConnectMesh(access: ConnectMeshAccess): AbortSignal {
    if (access?.status !== 'ready' || !access.signal || access.signal.aborted) throw Error('Mesh unavailable');
    return access.signal;
}
