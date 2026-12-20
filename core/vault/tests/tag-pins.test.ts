import { afterEach, beforeEach, expect, test } from 'bun:test';
import { storageKey } from '../src/comp/settings/storage-namespace';
import { TagPinStore, tagPinScope } from '../src/comp/settings/tag-pins';

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const data = new Map<string, string>();
const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key)
};
function install(value: typeof storage) {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value });
}
beforeEach(() => {
    data.clear();
    install(storage);
});
afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
});

const first = { uuid: 'personal-vault' }, second = { uuid: 'work-vault' };
const scope = tagPinScope([first]);
const tags = (...keys: string[]) => keys.map(key => ({ key }));

test('scope follows the set of open vaults and distinguishes the demo from real vaults', () => {
    const combined = tagPinScope([first, second]);
    expect(tagPinScope([second, first, second])).toBe(combined);
    expect(combined).not.toBe(scope);
    expect(tagPinScope([{ uuid: 'a,b' }])).not.toBe(tagPinScope([{ uuid: 'a' }, { uuid: 'b' }]));
    const demo = tagPinScope([{ uuid: 'random', demo: true }]);
    expect(tagPinScope([{ uuid: 'different', demo: true }])).toBe(demo);
    expect(tagPinScope([{ uuid: 'demo' }])).not.toBe(demo);
    expect(new TagPinStore(demo).save(['sample'])).toBe(true);
    expect(new TagPinStore(tagPinScope([{ uuid: '', demo: true }])).resolve(tags('sample'))).toEqual(['sample']);
});

test('pins persist in user order as distinct opaque IDs for each vault combination', () => {
    const keys = ['clients', '', '旅行', 'clients', 'invoices'];
    expect(new TagPinStore(scope).save(keys)).toBe(true);
    const index = tags('invoices', 'clients', 'other', '旅行', 'clients');
    expect(new TagPinStore(scope).resolve(index)).toEqual(['clients', '旅行', 'invoices']);
    const combined = new TagPinStore(tagPinScope([first, second]));
    expect(combined.resolve(index)).toEqual([]);
    expect(combined.save(['clients'])).toBe(true);
    expect(new TagPinStore(tagPinScope([second, first])).resolve(index)).toEqual(['clients']);
    expect(data.size).toBe(2);
    const [[name, single], [, multiple]] = [...data];
    expect(name.startsWith(storageKey('tag-pins:'))).toBe(true);
    expect(JSON.parse(single)).toHaveLength(3);
    expect(JSON.parse(single)[0]).not.toBe(JSON.parse(multiple)[0]);
    for (const value of ['clients', '旅行', 'invoices', first.uuid, second.uuid]) {
        expect(JSON.stringify([...data])).not.toContain(value);
    }
});

test('an incomplete index never erases pins and newly available tags resolve after repeated lookups', () => {
    new TagPinStore(scope).save(['private', 'work']);
    const store = new TagPinStore(scope);
    expect(store.resolve([])).toEqual([]);
    expect(store.resolve(tags('work', 'other'))).toEqual(['work']);
    expect(store.resolve(tags('other', 'work'))).toEqual(['work']);
    expect(store.resolve(tags('work', 'private'))).toEqual(['private', 'work']);
    expect(store.resolve(tags('private'))).toEqual(['private']);
    expect(store.resolve(tags('work', 'private'))).toEqual(['private', 'work']);
});

test('renaming before the first lookup ignores case, merges at the earliest position and supports removal', () => {
    new TagPinStore(scope).save(['old', 'middle', 'new', 'last']);
    const store = new TagPinStore(scope);
    store.rename('Old', 'NEW');
    store.rename('Last', 'Personal');
    store.rename('PERSONAL', 'Personal');
    store.rename('unrelated', 'other');
    const index = tags('new', 'old', 'personal', 'middle', 'other', 'last');
    expect(store.resolve(index)).toEqual(['new', 'middle', 'personal']);
    store.rename('Personal', 'New');
    store.rename('MIDDLE');
    expect(new TagPinStore(scope).resolve(index)).toEqual(['new']);
    store.rename('new', '');
    expect(data.size).toBe(0);
});

test('invalid records and unknown IDs do not expose tags or replace saved data during reads', () => {
    new TagPinStore(scope).save(['work']);
    const [[name, raw]] = [...data];
    const [id] = JSON.parse(raw);
    for (const broken of ['{', 'null', '{}', '"work"', '[null,12,"work"]']) {
        data.set(name, broken);
        expect(new TagPinStore(scope).resolve(tags('work'))).toEqual([]);
        expect(data.get(name)).toBe(broken);
    }
    data.set(name, JSON.stringify([{}, null, 'f'.repeat(64), id, id, 'other']));
    expect(new TagPinStore(scope).resolve(tags('work', 'other'))).toEqual(['work']);
});

test('missing vault identities and blocked storage keep the current selection in memory', () => {
    for (const files of [[], [first, { uuid: '' }]]) {
        const store = new TagPinStore(tagPinScope(files));
        expect(store.save(['work'])).toBe(false);
        expect(store.resolve(tags('work'))).toEqual(['work']);
    }
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
    const store = new TagPinStore(scope);
    expect(store.save(['work'])).toBe(false);
    store.rename('WORK', 'Home');
    expect(store.resolve(tags('home', 'work'))).toEqual(['home']);
    expect(data.size).toBe(0);
    install(storage);
    expect(store.save(['home'])).toBe(true);
    expect(new TagPinStore(scope).resolve(tags('home'))).toEqual(['home']);
});

test('failed and silently dropped writes report failure without discarding the in-memory update', () => {
    const store = new TagPinStore(scope);
    expect(store.save(['original'])).toBe(true);
    install({ ...storage, setItem() { throw Error('quota'); } });
    expect(store.save(['next'])).toBe(false);
    expect(store.resolve(tags('original', 'next'))).toEqual(['next']);
    install({ ...storage, removeItem: () => false });
    expect(store.save([])).toBe(false);
    expect(store.resolve(tags('original', 'next'))).toEqual([]);
    expect(new TagPinStore(scope).resolve(tags('original', 'next'))).toEqual(['original']);
});
