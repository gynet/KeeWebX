import { expect, mock, test } from 'bun:test';
import type { AppModel } from 'models/app-model';
import { bindPanel, createPanelRegistry } from '../src/extension-host/panel-contribution';

type Props = { model: AppModel };
type Context = Props & { onBrowse(): void };
const bind = bindPanel<Context>();
const select = ({ model }: Context): Props => ({ model });
const Settings = (_props: Props) => null;

function example(id: `core.${string}` = 'core.example') {
    return {
        apiVersion: 1 as const,
        extension: { id, name: 'Example', kind: 'storage' as const, packageVersion: '2.1.0' },
        icon: 'cloud' as const,
        describe: (_model: AppModel) => 'Example description',
        getSettings: mock(() => Settings),
        shortcut: { section: 'saving' as const, label: 'Example settings' }
    };
}

test('registration and descriptions stay lazy, rendering selects only the current panel props', () => {
    const source = example();
    const panel = bind(source, select);
    const registry = createPanelRegistry([panel] as const);
    const context = { model: {} as AppModel, onBrowse() {} };
    expect(registry.get(panel.id)?.describe(context.model)).toBe('Example description');
    expect(source.getSettings).not.toHaveBeenCalled();

    for (const model of [context.model, {} as AppModel]) {
        const view = panel.render({ ...context, model });
        expect(view.type).toBe(Settings);
        expect(Object.keys(view.props)).toEqual(['model']);
        expect(view.props.model).toBe(model);
    }
    expect(source.getSettings).toHaveBeenCalledTimes(1);
});

test('the directory title can describe the extension without renaming its shortcut', () => {
    const panel = bind({ ...example(), listingTitle: 'Example · Local storage' }, select);
    expect(panel.listingTitle).toBe('Example · Local storage');
    expect(panel.name).toBe('Example');
    expect(bind(example(), select).listingTitle).toBe('Example');
    expect(() => bind({ ...example(), listingTitle: ' ' }, select)).toThrow('metadata');
});

test('a page uses the registered panel for every launcher without loading inline panels', () => {
    const source = example();
    const page = bind({ ...source, presentation: 'page' }, select);
    const inline = bind(example('core.inline'), select);
    const registry = createPanelRegistry([page, inline]);
    expect(registry.page(page.id)).toBe(registry.get(page.id));
    expect(registry.page(inline.id)).toBeUndefined();
    expect(registry.page('installed')).toBeUndefined();
    expect(source.getSettings).not.toHaveBeenCalled();
});

test('a registry preserves order and snapshots provider metadata and shortcuts', () => {
    const source = example();
    const first = bind(source, select);
    const second = bind(example('core.new-panel'), select);
    const inputs = [first, second];
    const registry = createPanelRegistry(inputs);
    inputs.reverse();
    Object.assign(source.extension, { id: 'core.changed', name: 'Changed', packageVersion: '3.0.0' });
    source.shortcut.label = 'Changed';
    source.describe = () => 'Changed';
    expect(registry.entries).toEqual([first, second]);
    expect(Object.isFrozen(registry.entries)).toBe(true);
    expect(registry.get('core.example')).toBe(first);
    expect(registry.get('core.new-panel')).toBe(second);
    expect(registry.get('core.changed')).toBeUndefined();
    expect(first).toMatchObject({
        id: 'core.example', name: 'Example', packageVersion: '2.1.0', icon: 'cloud',
        shortcut: { section: 'saving', label: 'Example settings' }
    });
    expect(first.describe({} as AppModel)).toBe('Example description');
});

test('incompatible or incomplete panel exports fail before rendering', () => {
    const source = example();
    const register = (changes: Record<string, unknown>) =>
        createPanelRegistry([bind({ ...source, ...changes }, select)]);
    for (const changes of [
        { apiVersion: 2 }, { icon: ' ' }, { describe: undefined }, { getSettings: undefined }, { presentation: 'invalid' },
        { shortcut: { section: 'unknown', label: 'Example' } }, { shortcut: { section: 'saving', label: ' ' } }
    ]) {
        expect(() => register(changes)).toThrow();
    }
    for (const changes of [
        { id: 'example' }, { id: 'core.bad id' }, { name: '  ' }, { kind: 'unknown' },
        { packageVersion: undefined }, { packageVersion: ' ' }, { packageVersion: 'invalid' }
    ]) {
        expect(() => register({ extension: { ...source.extension, ...changes } })).toThrow();
    }
    expect(source.getSettings).not.toHaveBeenCalled();
});

test('duplicate IDs are rejected even for distinct providers', () => {
    const panels = [bind(example(), select), bind(example(), select)];
    expect(() => createPanelRegistry(panels)).toThrow();
});

test('an invalid settings export is rejected on first use and does not poison the next attempt', () => {
    const source = example();
    source.getSettings.mockReturnValueOnce(undefined as unknown as typeof Settings);
    const panel = bind(source, select);
    const context = { model: {} as AppModel, onBrowse() {} };
    expect(() => panel.render(context)).toThrow('core.example');
    expect(panel.render(context).type).toBe(Settings);
});

test('required providers gate settings before loading, optional providers only gate the feature', () => {
    const consumer = example('core.consumer');
    const must = { 'core.provider': '>=2.0.0' };
    const services = ['mesh.transport'];
    const required = bind({ ...consumer, extension: { ...consumer.extension, dependencies: must } }, select);
    const optional = example('core.optional');
    const legacy = bind({ ...optional, extension: { ...optional.extension, optionalDependencies: must } }, select);
    const missing = createPanelRegistry([required, legacy]);
    expect(missing.get(required.id)).toBeUndefined();
    expect(missing.get(legacy.id)).toBe(legacy);
    expect(consumer.getSettings).not.toHaveBeenCalled();

    const source = example('core.provider');
    const provider = bind({ ...source, extension: { ...source.extension, provides: services } }, select);
    must['core.provider'] = '>=9.0.0';
    services[0] = 'vault.read';
    const registry = createPanelRegistry([required, legacy, provider]);
    const graph = registry.resolve();
    expect(registry.get(required.id)).toBe(required);
    expect(graph.provides(required.id, provider.id, 'mesh.transport')).toBe(true);
    expect(graph.provides(legacy.id, provider.id, 'vault.read')).toBe(false);
    const paused = registry.resolve(id => id !== provider.id);
    expect(registry.get(required.id, paused)).toBeUndefined();
    expect(registry.get(legacy.id, paused)).toBe(legacy);
    expect(registry.get(provider.id, paused)).toBe(provider);
    expect(graph.active(required.id)).toBe(true);
    expect(consumer.getSettings).not.toHaveBeenCalled();
});
