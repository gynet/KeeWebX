import { resolveDependencies } from '../../core/extension-contract/src/dependencies';
import { connectMeshAccess, coreConnectExtension } from '../../extensions/connect/app/mesh-dependency';
import { MeshDependency } from '../../extensions/keewebx-mesh/dependency';
import { meshExtension } from '../../extensions/keewebx-mesh/descriptor';

/** Use the same two descriptors and revocable profile state as the App.
 * Each simulated device has its own local enablement and membership. */
export async function openMesh(signal: AbortSignal, joined: () => Promise<boolean>) {
    signal.throwIfAborted();
    let enabled = true;
    const provider = new MeshDependency(() => enabled, joined);
    const graph = resolveDependencies([coreConnectExtension, meshExtension]);
    const state = await new Promise<ReturnType<MeshDependency['read']>>((resolve, reject) => {
        const unsubscribe = provider.subscribe(() => {
            const result = provider.read();
            if (!result.checking) resolve(result);
        });
        signal.addEventListener('abort', () => {
            unsubscribe();
            reject(Error('Device stopped'));
        }, { once: true });
    });
    return {
        access: connectMeshAccess(graph, state),
        disable() {
            enabled = false;
            provider.refresh();
        }
    };
}
