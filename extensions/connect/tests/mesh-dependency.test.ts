import { expect, test } from 'bun:test';
import { resolveDependencies } from '../../../core/extension-contract/src/dependencies';
import { connectMeshAccess, coreConnectExtension as connect, requireConnectMesh } from '../app/mesh-dependency';

const mesh = {
    id: 'core.mesh', packageVersion: '0.2.0',
    provides: ['mesh.identity', 'mesh.transport', 'mesh.membership']
};
const graph = resolveDependencies([connect, mesh]);
const joined = () => ({ enabled: true, joined: true, signal: new AbortController().signal });

test('Legacy runs even if Mesh cannot start, without falling back to another provider', () => {
    for (const [expected, snapshot] of [
        ['missing', resolveDependencies([connect, { ...mesh, id: 'core.other' }])],
        ['disabled', resolveDependencies([connect, mesh], id => id !== mesh.id)],
        ['blocked', resolveDependencies([connect, { ...mesh, dependencies: { 'core.other': '1.0.0' } }])],
        ['incompatible', resolveDependencies([connect, { ...mesh, packageVersion: '0.2.0-beta.1' }])]
    ] as const) {
        expect(snapshot.active(connect.id)).toBe(true);
        const access = connectMeshAccess(snapshot, joined());
        expect(access).toEqual({ status: expected });
        expect(() => requireConnectMesh(access)).toThrow('Mesh unavailable');
    }
});

test('a disabled consumer or missing contract cannot be made ready by a live network', () => {
    expect(connectMeshAccess(resolveDependencies([connect, mesh], id => id !== connect.id), joined()).status)
        .toBe('blocked');
    expect(connectMeshAccess(resolveDependencies([mesh]), joined()).status).toBe('blocked');
    for (const capability of mesh.provides) {
        const partial = { ...mesh, provides: mesh.provides.filter(item => item !== capability) };
        expect(connectMeshAccess(resolveDependencies([connect, partial]), joined()).status).toBe('incompatible');
    }
});

test('no Mesh lifetime is handed out before membership is confirmed', () => {
    expect(connectMeshAccess(graph)).toEqual({ status: 'incompatible' });
    expect(connectMeshAccess(graph, { ...joined(), enabled: false })).toEqual({ status: 'disabled' });
    expect(connectMeshAccess(graph, { ...joined(), checking: true })).toEqual({ status: 'checking' });
    expect(connectMeshAccess(graph, { enabled: true, joined: false, unavailable: true })).toEqual({ status: 'blocked' });
    expect(connectMeshAccess(graph, { ...joined(), joined: false })).toEqual({ status: 'not-joined' });
    expect(connectMeshAccess(graph, { enabled: true, joined: true })).toEqual({ status: 'blocked' });
});

test('an expired Mesh lifetime cannot be reused after rejoining', () => {
    const previous = new AbortController();
    const state = { ...joined(), signal: previous.signal };
    const access = connectMeshAccess(graph, state);
    expect(requireConnectMesh(access)).toBe(previous.signal);
    previous.abort();
    expect(connectMeshAccess(graph, state)).toEqual({ status: 'blocked' });
    const next = joined();
    expect(requireConnectMesh(connectMeshAccess(graph, next))).toBe(next.signal);
    expect(() => requireConnectMesh(access)).toThrow('Mesh unavailable');
});
