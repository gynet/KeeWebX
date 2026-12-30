import { expect, test } from 'bun:test';
import { dependencyMetadata, resolveDependencies, type ExtensionDescriptor } from '../src/index';

test('the SDK resolves bundled extension metadata without starting a provider', () => {
    const client: ExtensionDescriptor = {
        id: 'core.connect', packageVersion: '1.0.0',
        ...dependencyMetadata({ optionalDependencies: { 'core.mesh': '>=0.2.0' } })
    };
    const mesh: ExtensionDescriptor = {
        id: 'core.mesh', packageVersion: '0.2.0', provides: ['mesh.transport']
    };
    const standalone = resolveDependencies([client]);
    expect(standalone.active(client.id)).toBe(true);
    expect(standalone.status(client.id, mesh.id)).toBe('missing');
    const ready = resolveDependencies([client, mesh]);
    expect(ready.order).toEqual([mesh.id, client.id]);
    expect(ready.provides(client.id, mesh.id, 'mesh.transport')).toBe(true);
    expect(ready.provides(client.id, mesh.id, 'mesh.membership')).toBe(false);
});

test('Node can import the dependency API from the built package entry point', () => {
    const check = Bun.spawnSync(['node', '--input-type=module', '-e', `
        import { dependencyMetadata, resolveDependencies } from '@keewebx/sdk';
        const metadata = dependencyMetadata({ dependencies: { 'core.mesh': '0.2.0' } });
        const graph = resolveDependencies([{ id: 'core.storage', packageVersion: '2.1.0', ...metadata }]);
        console.log(graph.status('core.storage', 'core.mesh'), graph.active('core.storage'));
    `], { cwd: import.meta.dir });
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    expect(check.stdout.toString().trim()).toBe('missing false');
});
