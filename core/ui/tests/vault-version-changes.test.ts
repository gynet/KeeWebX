import { expect, test } from 'bun:test';
import { Credentials, CryptoEngine, Kdbx, KdbxEntry, ProtectedValue } from 'kdbxweb';
import { argon2 } from '../../db/test/test-support/argon2';
import { vaultVersionChanges } from '../src/vault-version-changes';

CryptoEngine.setArgon2Impl(argon2);

async function fixture() {
    const credentials = new Credentials(ProtectedValue.fromString('fixture'));
    const db = Kdbx.create(credentials, 'Personal');
    const group = db.createGroup(db.getDefaultGroup(), 'Travel');
    const entry = db.createEntry(group);
    entry.fields.set('Title', 'Maps');
    entry.fields.set('Password', ProtectedValue.fromString('old value'));
    const load = (bytes: ArrayBuffer) => Kdbx.load(bytes.slice(0), credentials);
    const bytes = await db.save();
    const [before, after] = await Promise.all([load(bytes), load(bytes)]);
    const folder = after.getGroup(group.uuid)!;
    return { before, after, folder, item: folder.entries[0], load };
}

test('a new serialization, access times, browsing and entry history bookkeeping are not content edits', async () => {
    const { before, after, folder, item, load } = await fixture();
    item.times.update();
    item.times.usageCount = 10;
    item.times.expiryTime = new Date();
    item.pushHistory();
    folder.expanded = !folder.expanded;
    folder.lastTopVisibleEntry = item.uuid;
    after.meta.lastSelectedGroup = folder.uuid;
    item.autoType.defaultSequence = '';
    expect(vaultVersionChanges(before, after)).toEqual([]);
    expect(vaultVersionChanges(before, await load(await after.save()))).toEqual([]);
});

test('an edit exposes only the title and deduplicated categories, never values, custom names or attachment names', async () => {
    const { before, after, item, load } = await fixture();
    item.fields.set('UserName', 'hidden account');
    item.fields.set('Password', ProtectedValue.fromString('new value'));
    item.fields.set('URL', 'https://example.org');
    item.fields.set('Notes', 'private note');
    item.fields.set('TOTP Seed', ProtectedValue.fromString('seed'));
    item.fields.set('TOTP Settings', 'private settings');
    item.fields.set('Custom name', 'private field');
    item.fields.set('Another field', ProtectedValue.fromString('private value'));
    item.tags = ['private tag'];
    item.binaries.set('private file', await after.createBinary(Uint8Array.of(1, 2, 3).buffer));
    item.times.expires = true;
    item.icon = 3;
    item.autoType.enabled = !item.autoType.enabled;
    const expected = [{ object: 'entry', title: 'Maps', kind: 'edited', fields: [
        'username', 'password', 'url', 'notes', 'otp', 'custom', 'tags', 'attachments', 'icon', 'expiry', 'settings'
    ] }];
    const saved = await load(await after.save());
    expect(vaultVersionChanges(before, saved)).toEqual(expected);
    expect(vaultVersionChanges(saved, before)).toEqual(expected);
});

test('protected fields are compared without materializing text or mutating either side', async () => {
    const { before, after, folder, item } = await fixture();
    const password = before.getGroup(folder.uuid)!.entries[0].fields.get('Password') as ProtectedValue;
    const replacement = ProtectedValue.fromString('another');
    item.fields.set('Password', replacement);
    const scratch: Uint8Array[] = [];
    for (const value of [password, replacement]) {
        const read = value.getBinary.bind(value);
        value.getBinary = () => { const bytes = read(); scratch.push(bytes); return bytes; };
        value.getText = () => { throw Error('text materialized'); };
    }
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'entry', kind: 'edited', title: 'Maps', fields: ['password'] }
    ]);
    expect(scratch.every(buffer => buffer.every(byte => byte === 0))).toBe(true);
    expect(password.includes('old value')).toBe(true);
    expect(replacement.includes('another')).toBe(true);
});

test('protected, missing and reference titles never fall back to another field or reveal a reference', async () => {
    const { before, after, folder, item } = await fixture();
    item.fields.set('Title', ProtectedValue.fromString('protected title'));
    item.fields.set('UserName', 'never use this');
    const added = after.createEntry(folder);
    added.fields.set('Title', '{REF:U@I:00000000000000000000000000000000}');
    const unnamed = after.createEntry(folder);
    unnamed.fields.delete('Title');
    unnamed.fields.set('URL', 'do not use');
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'entry', kind: 'renamed', title: '', fields: ['title', 'username'] },
        { object: 'entry', kind: 'added', title: '', fields: [] },
        { object: 'entry', kind: 'added', title: '', fields: [] }
    ]);
});

test('custom data compares keys and values without exposing either or reporting timestamp churn', async () => {
    const { before, after, folder, item } = await fixture();
    const original = before.getGroup(folder.uuid)!.entries[0];
    original.customData = new Map([['private name', { value: 'private data' }]]);
    item.customData = new Map([['private name', { value: 'private data', lastModified: new Date() }]]);
    expect(vaultVersionChanges(before, after)).toEqual([]);
    item.customData = new Map([['replacement', { value: 'private data' }]]);
    after.meta.customData.set('hidden', { value: 'private' });
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'vault', kind: 'edited', title: 'Personal', fields: ['custom'] },
        { object: 'entry', kind: 'edited', title: 'Maps', fields: ['custom'] }
    ]);
});

test('replacing an entry by another with the same title is distinct from renaming one', async () => {
    const { before, after, folder, item } = await fixture();
    item.fields.set('Title', 'New name');
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'entry', kind: 'renamed', title: 'New name', fields: ['title'] }
    ]);
    after.move(item, null);
    after.createEntry(folder).fields.set('Title', 'Maps');
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'entry', kind: 'added', title: 'Maps', fields: [] },
        { object: 'entry', kind: 'removed', title: 'Maps', fields: [] }
    ]);
});

test('a move and edit share one row even if the destination group has the same name', async () => {
    const { before, after, item } = await fixture();
    const target = after.createGroup(after.getDefaultGroup(), 'Travel');
    after.move(item, target);
    item.fields.set('Notes', 'private note');
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'group', kind: 'added', title: 'Travel', fields: [] },
        { object: 'entry', kind: 'moved', title: 'Maps', fields: ['notes'] }
    ]);
});

test('trashing and restoring a subtree apply to its contents, independent of parent pointers below it', async () => {
    const { before, after, folder } = await fixture();
    after.remove(folder);
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'group', kind: 'trashed', title: 'Travel', fields: [] },
        { object: 'entry', kind: 'trashed', title: 'Maps', fields: [] }
    ]);
    expect(vaultVersionChanges(after, before)).toEqual([
        { object: 'group', kind: 'restored', title: 'Travel', fields: [] },
        { object: 'entry', kind: 'restored', title: 'Maps', fields: [] }
    ]);
});

test('a mirrored root rename appears once alongside actual settings and group edits', async () => {
    const { before, after, folder } = await fixture();
    after.meta.name = after.getDefaultGroup().name = 'Family';
    after.meta.defaultUser = 'hidden';
    after.meta.historyMaxItems = 82;
    folder.name = 'Places';
    folder.notes = 'hidden';
    folder.enableSearching = false;
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'vault', kind: 'renamed', title: 'Family', fields: ['title', 'username', 'settings'] },
        { object: 'group', kind: 'renamed', title: 'Places', fields: ['title', 'notes', 'settings'] }
    ]);
});

test('attachment changes compare content even when size and name are identical', async () => {
    const { before, after, folder, item } = await fixture();
    const a = before.getGroup(folder.uuid)!.entries[0];
    a.binaries.set('file', await before.createBinary(Uint8Array.of(1).buffer));
    item.binaries.set('file', Uint8Array.of(1).buffer);
    expect(vaultVersionChanges(before, after)).toEqual([]);
    item.binaries.set('file', await after.createBinary(Uint8Array.of(2).buffer));
    expect(vaultVersionChanges(before, after)).toEqual([
        { object: 'entry', kind: 'edited', title: 'Maps', fields: ['attachments'] }
    ]);
});

test('ambiguous identities do not emit a made-up comparison', async () => {
    const { before, after, folder, item } = await fixture();
    folder.entries.push(item);
    expect(() => vaultVersionChanges(before, after)).toThrow('Ambiguous vault history');
    folder.entries.pop();
    const other = new KdbxEntry();
    other.uuid = folder.uuid;
    after.move(folder, null);
    after.getDefaultGroup().entries.push(other);
    expect(() => vaultVersionChanges(before, after)).toThrow('Ambiguous vault history');
});
