import { expect, test } from 'bun:test';
import { compactTagLimit, compactTags, indexTags, matchingTags, movePin, orderedTags } from '../src/tag-index';

function source(...entries: string[][]) {
    return {
        forEachEntry(_: unknown, visit: (entry: { tags: string[] }) => void) {
            for (const tags of entries) visit({ tags });
        }
    };
}

test('count matching entries once per tag and across only the selected vaults', () => {
    const work = source(['Work', 'work', 'Work', 'team'], ['work'], []);
    const home = source(['Team', 'home'], ['WORK', 'home']);
    expect(indexTags([work])).toEqual([
        { key: 'work', name: 'Work', count: 2 },
        { key: 'team', name: 'team', count: 1 }
    ]);
    expect(indexTags([work, home])).toEqual([
        { key: 'work', name: 'Work', count: 3 },
        { key: 'home', name: 'home', count: 2 },
        { key: 'team', name: 'team', count: 2 }
    ]);
    expect(indexTags([])).toEqual([]);
});

test('keep a selected rare tag in the compact set without changing the ranking', () => {
    const tags = indexTags([source(Array.from({ length: compactTagLimit + 3 }, (_, i) => 'tag' + i), ['z'], ['z'])]);
    const rare = tags.at(-1)!;
    const compact = compactTags(tags);
    expect(compact).toHaveLength(compactTagLimit);
    expect(compact[0].key).toBe('z');
    expect(compactTags(tags, rare.key)).toEqual([...compact.slice(0, -1), rare]);
    expect(compactTags(tags, 'z')).toEqual(compact);
    expect(compactTags(tags, 'gone')).toEqual(compact);
    expect(compactTags([], 'gone')).toEqual([]);
});

test('search matches a literal substring and preserves display names and ranking', () => {
    const tags = indexTags([source(['Vault', 'Box', 'Box[2]', '购物', 'geo:Paris'], ['Vault'])]);
    expect(matchingTags(tags, '  bOX ').map(tag => tag.name)).toEqual(['Box', 'Box[2]']);
    expect(matchingTags(tags, '[').map(tag => tag.name)).toEqual(['Box[2]']);
    expect(matchingTags(tags, '购').map(tag => tag.name)).toEqual(['购物']);
    expect(matchingTags(tags, 'GEO:').map(tag => tag.name)).toEqual(['geo:Paris']);
    expect(matchingTags(tags, 'absent')).toEqual([]);
    expect(tags[0].name).toBe('Vault');
});

test('pins lead both rankings and keep their order when search limits the results', () => {
    const tags = indexTags([source(['Alpha', 'Bravo', 'Charlie', 'Delta'], ['Alpha'])]);
    const pins = ['charlie', 'delta', 'bravo'];
    const names = (rows: readonly { name: string }[]) => rows.map(tag => tag.name);
    expect(names(compactTags(tags, undefined, pins))).toEqual(['Charlie', 'Delta', 'Bravo', 'Alpha']);
    expect(names(orderedTags(matchingTags(tags, 'l'), pins))).toEqual(['Charlie', 'Delta', 'Alpha']);
    expect(names(orderedTags(tags, ['gone', 'delta', 'delta']))).toEqual(['Delta', 'Alpha', 'Bravo', 'Charlie']);
    expect(movePin(pins, 'bravo', -1)).toEqual(['charlie', 'bravo', 'delta']);
    expect(movePin(pins, 'charlie', 1)).toEqual(['delta', 'charlie', 'bravo']);
    expect(movePin(pins, 'charlie', -1)).toEqual(pins);
    expect(movePin(pins, 'gone', 1)).toEqual(pins);
    expect(pins).toEqual(['charlie', 'delta', 'bravo']);
});

test('the active filter never displaces a pin, including at capacity', () => {
    const tags = indexTags([source(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])]);
    const pins = tags.slice(0, compactTagLimit).map(tag => tag.key);
    expect(compactTags(tags, 'h', pins).map(tag => tag.key)).toEqual([...pins, 'h']);
    expect(compactTags(tags, 'a', pins)).toHaveLength(compactTagLimit);
    expect(compactTags(tags, 'h', pins.slice(1))).toHaveLength(compactTagLimit);
});
