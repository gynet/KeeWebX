import { expect, mock, test } from 'bun:test';
import { dependencyMetadata, resolveDependencies, type ExtensionDescriptor } from '../src/dependencies';
import { parseOfficialPack } from '../src/official';
import { validateThemePack } from '../src/theme-pack';
import { fixturePack } from './fixture';

const connect = { id: 'core.connect', packageVersion: '1.0.0', optionalDependencies: { 'core.mesh': '>=0.2.0' } };
const mesh = { id: 'core.mesh', packageVersion: '0.2.0', provides: ['mesh.identity', 'mesh.transport', 'mesh.membership'] };
const consumer = { id: 'core.consumer', packageVersion: '1.0.0', dependencies: { 'core.mesh': '>=0.2.0' } };

test('metadata is a deep immutable projection with no callbacks or absent keys', () => {
    expect(dependencyMetadata({ id: 'core.legacy' })).toEqual({});
    const fields = { ...connect, dependencies: { 'core.login': '2.5.1' },
        optionalDependencies: { ...connect.optionalDependencies }, provides: ['connect.fill'], render() {} };
    const copy = dependencyMetadata(fields);
    fields.dependencies['core.login'] = '2.5.2';
    fields.optionalDependencies['core.mesh'] = '0.1.0';
    fields.provides.push('connect.list');
    expect(copy).toEqual({ dependencies: { 'core.login': '2.5.1' },
        optionalDependencies: { 'core.mesh': '>=0.2.0' }, provides: ['connect.fill'] });
    for (const value of [copy, copy.dependencies, copy.optionalDependencies, copy.provides]) {
        expect(Object.isFrozen(value)).toBe(true);
    }
});

test('missing, outdated and disabled providers block required consumers only', () => {
    const transitive = { id: 'core.transitive', packageVersion: '1.0.0', dependencies: { 'core.consumer': '1.0.0' } };
    for (const state of ['missing', 'incompatible', 'disabled']) {
        const rows = [transitive, consumer, connect, ...(state === 'missing' ? [] :
            [{ ...mesh, packageVersion: state === 'incompatible' ? '0.2.0-beta.3' : mesh.packageVersion }])];
        const graph = resolveDependencies(rows, id => id !== mesh.id || state !== 'disabled');
        expect(graph.active(connect.id)).toBe(true);
        expect(graph.active(consumer.id)).toBe(false);
        expect(graph.active(transitive.id)).toBe(false);
        expect(graph.status(connect.id, mesh.id)).toBe(state);
        expect(graph.status(consumer.id, mesh.id)).toBe(state);
        expect(graph.status(transitive.id, consumer.id)).toBe('blocked');
        expect(graph.provides(connect.id, mesh.id, 'mesh.transport')).toBe(false);
    }
});

test('capabilities require a live declared edge and an active consumer', () => {
    const unknown = { id: 'core.extra', packageVersion: '1.0.0' };
    const graph = resolveDependencies([connect, consumer, mesh, unknown], id => id !== consumer.id);
    expect(graph.order).toEqual([mesh.id, connect.id, unknown.id]);
    expect(graph.status(consumer.id, mesh.id)).toBe('available');
    expect(graph.provides(consumer.id, mesh.id, 'mesh.identity')).toBe(false);
    expect(graph.provides(connect.id, mesh.id, 'mesh.identity')).toBe(true);
    expect(graph.provides(connect.id, mesh.id, 'mesh.vault')).toBe(false);
    expect(graph.status(unknown.id, mesh.id)).toBe('undeclared');
    expect(graph.status('core.unknown', mesh.id)).toBe('undeclared');
    expect(graph.status(connect.id, 'constructor')).toBe('undeclared');
    expect(graph.provides(unknown.id, mesh.id, 'mesh.transport')).toBe(false);
    expect(graph.active('core.unknown')).toBe(false);
    expect(Object.isFrozen(graph.order)).toBe(true);
});

test('required cycles block participants, optional cycles break in stable order', () => {
    const cycle = { ...mesh, dependencies: { [consumer.id]: '1.0.0' } };
    const graph = resolveDependencies([consumer, cycle, connect]);
    expect(graph.order).toEqual([connect.id]);
    expect(graph.status(connect.id, mesh.id)).toBe('blocked');
    expect(graph.status(consumer.id, mesh.id)).toBe('blocked');
    const soft = { ...mesh, optionalDependencies: { [connect.id]: '1.0.0' } };
    expect(resolveDependencies([connect, soft]).order).toEqual([connect.id, mesh.id]);
    const required = { ...connect, optionalDependencies: { [consumer.id]: '1.0.0' } };
    const mixed = { ...mesh, optionalDependencies: { [connect.id]: '1.0.0' } };
    expect(resolveDependencies([required, consumer, mixed]).order).toEqual([connect.id, mesh.id, consumer.id]);
    const self = { ...mesh, dependencies: { [mesh.id]: '0.2.0' } };
    expect(resolveDependencies([self]).active(mesh.id)).toBe(false);
});

test('an unavailable optional grandparent cannot delay a provider behind its active consumer', () => {
    const unavailable = { ...consumer, dependencies: { 'core.missing': '0.0.1' } };
    const provider = { ...mesh, optionalDependencies: { [consumer.id]: '1.0.0' } };
    expect(resolveDependencies([connect, provider, unavailable]).order).toEqual([mesh.id, connect.id]);
});

test('resolution snapshots versions, capabilities and enablement, one check per extension', () => {
    const local = { ...mesh, packageVersion: '0.2.0+build.11', provides: [...mesh.provides] };
    const exact = { ...consumer, dependencies: { [mesh.id]: '0.2.0' } };
    const enabled = mock(() => true);
    const graph = resolveDependencies([exact, local], enabled);
    local.provides.length = 0;
    local.packageVersion = '0.2.1';
    expect(graph.provides(exact.id, mesh.id, 'mesh.identity')).toBe(true);
    expect(enabled).toHaveBeenCalledTimes(2);
    expect(resolveDependencies([exact, local]).status(exact.id, mesh.id)).toBe('incompatible');
    expect(resolveDependencies([connect, local]).status(connect.id, mesh.id)).toBe('available');
});

test('reject invalid or duplicate descriptors and malformed ranges', () => {
    expect(() => resolveDependencies([mesh, mesh])).toThrow('Duplicate');
    expect(() => resolveDependencies([{ ...mesh, packageVersion: 'v1' }])).toThrow();
    expect(() => resolveDependencies([{ ...mesh, optionalDependencies: { [mesh.id]: '0.2.0' } }])).toThrow();
    for (const id of ['mesh', 'official.theme.fake', 'core.', 'core.__proto__', 'core.sub.Test', 'core.mesh\n']) {
        expect(() => resolveDependencies([{ ...mesh, id }])).toThrow();
        expect(() => dependencyMetadata({ dependencies: { [id]: '1.0.0' } })).toThrow();
    }
    for (const range of ['*', '>=', '>= 1.0.0', '^0.2.0', '1.0', '01.0.0', '1.0.0\n']) {
        expect(() => dependencyMetadata({ optionalDependencies: { [mesh.id]: range } })).toThrow();
    }
    expect(() => dependencyMetadata({ ...connect, dependencies: consumer.dependencies })).toThrow('both');
});

test('invalid keys and accessors cannot add undeclared dependencies or execute code', () => {
    const getter = mock(() => 'core.mesh');
    for (const value of [
        { dependencies: JSON.parse('{"__proto__":"1.0.0"}') },
        { dependencies: Object.create(consumer.dependencies) }, { optionalDependencies: [] },
        { provides: [1] }, { provides: new Array(1) }, { provides: ['mesh'] },
        { provides: ['mesh.transport', 'mesh.transport'] }, { provides: ['mesh.*'] },
        { provides: Object.defineProperty([], 0, { get: getter, enumerable: true }) },
        { dependencies: { [Symbol()]: '1.0.0' } }, { optionalDependencies: null },
        { dependencies: Object.defineProperty({}, 'core.mesh', { get: getter, enumerable: true }) },
        Object.defineProperty({}, 'provides', { get: getter, enumerable: true })
    ]) expect(() => dependencyMetadata(value as ExtensionDescriptor)).toThrow();
    expect(() => resolveDependencies([Object.defineProperty({ ...mesh }, 'id', { get: getter })])).toThrow();
    expect(getter).not.toHaveBeenCalled();
});

test('data-only packs cannot opt into bundled services', () => {
    for (const fields of [{ provides: mesh.provides }, { optionalDependencies: connect.optionalDependencies },
        { dependencies: consumer.dependencies }]) {
        expect(() => validateThemePack({ ...fixturePack(), ...fields })).toThrow('unsupported fields');
        const pack = { ...fields, kind: 'theme', id: 'official.theme.example', schemaVersion: 1,
            apiVersion: 1, permissions: [], name: 'Harbor', version: '1.0.0', notes: 'Example', data: fixturePack() };
        expect(() => parseOfficialPack(JSON.stringify(pack))).toThrow('unsupported fields');
    }
});
