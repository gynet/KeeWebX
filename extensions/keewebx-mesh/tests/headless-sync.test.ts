import { expect, test } from 'bun:test';
import { hash } from '@keewebx/crypto';
import { editors, sync } from './headless-vault';

type Group = Awaited<ReturnType<typeof editors>>;

async function converged(group: Group, expected: string) {
    const head = await hash(group[0].disk);
    for (const editor of group) {
        expect(await hash(editor.disk)).toBe(head);
        const db = await editor.open();
        const entries = db.getDefaultGroup().entries;
        expect(entries).toHaveLength(1);
        expect(entries[0].fields.get('Notes')).toBe(expected);
        for (const peer of editor.record.peers) {
            expect(peer.pendingHead).toBeUndefined();
            expect(peer.resolved).toBeUndefined();
        }
    }
}

test('lost receipt after a real KDBX install resumes without another payload or file write', async () => {
    const [desk, phone] = await editors(2, 'base');
    await desk.edit('first');
    const previous = phone.disk;
    expect(await sync(desk, phone, { dropReceipt: true })).toEqual({ status: 'interrupted', payloads: 1 });
    expect(phone.record.previous).toEqual(previous);
    expect(desk.peer(phone).head).not.toBe(phone.peer(desk).head);
    expect(await sync(phone, desk)).toEqual({ status: 'confirmed', payloads: 0 });
    expect(desk.peer(phone).head).toBe(await hash(phone.disk));
    expect([desk.writes, phone.writes]).toEqual([0, 1]);
    await phone.edit('second');
    expect(await sync(desk, phone)).toEqual({ status: 'confirmed', payloads: 1 });
    await converged([desk, phone], 'second');
}, 15000);

test('independent saves of the same content need no review on first sync', async () => {
    const [a, b] = await editors(2, 'unchanged');
    for (const editor of [a, b]) {
        const [peer] = editor.record.peers;
        delete peer.head;
        delete peer.base;
        editor.disk = await (await editor.open()).save();
    }
    expect(await hash(a.disk)).not.toBe(await hash(b.disk));
    expect((await sync(a, b)).status).toBe('confirmed');
    await converged([a, b], 'unchanged');
    expect(await sync(b, a)).toEqual({ status: 'confirmed', payloads: 0 });
}, 15000);

test('opposite decisions made offline reopen only the unresolved line and keep both files', async () => {
    const [a, b] = await editors(2, 'a\nb\nc');
    await Promise.all([a.edit('A\nleft\nc'), b.edit('a\nright\nC')]);
    expect((await sync(a, b)).status).toBe('review');
    await Promise.all([a.resolve(b, ['local']), b.resolve(a, ['local'])]);
    const decisions = [await hash(a.disk), await hash(b.disk)];
    expect((await sync(b, a)).status).toBe('review');
    expect([await hash(a.disk), await hash(b.disk)]).toEqual(decisions);
    expect(await b.resolve(a, ['remote'])).toEqual([['Notes', 2]]);
    expect((await sync(a, b)).status).toBe('confirmed');
    await converged([a, b], 'A\nleft\nC');
}, 15000);

for (const count of [3, 4]) {
    test(`${count} independent KDBX copies merge offline edits, then replay without extra versions`, async () => {
        const group = await editors(count, 'a\nb\nc\nd');
        const changes = ['A\nb\nc\nd', 'a\nB\nc\nd', 'a\nb\nC\nd', 'a\nb\nc\nD'];
        await Promise.all(group.map((editor, i) => editor.edit(changes[i])));
        const [a, b, c, d] = group;
        // With four editors, two different merged versions meet at b and c.
        const pairs = d ? [[a, b], [d, c]] : [[a, b]];
        await Promise.all(pairs.map(async ([left, right]) => {
            expect((await sync(left, right)).status).toBe('confirmed');
        }));
        expect((await sync(c, b)).status).toBe('confirmed');
        expect((await sync(a, b)).status).toBe('confirmed');
        if (d) expect((await sync(c, d)).status).toBe('confirmed');
        await converged(group, d ? 'A\nB\nC\nD' : 'A\nB\nC\nd');
        const writes = group.map(editor => editor.writes);
        for (const [i, editor] of group.entries()) {
            const next = group[(i + 1) % count];
            expect(await sync(next, editor)).toEqual({ status: 'confirmed', payloads: 0 });
        }
        expect(group.map(editor => editor.writes)).toEqual(writes);
    }, 20000);
}

test('both sides retain a conflict through restart and propagate the reviewed lines to offline editors', async () => {
    const group = await editors(4, 'a\nb\nc\nd\ne\nf');
    const [a, b, c, d] = group;
    await Promise.all([a.edit('A\nB1\nc\nD1\ne\nf'), b.edit('a\nB2\nC\nD2\ne\nf'),
        c.edit('a\nb\nc\nd\nE\nf'), d.edit('a\nb\nc\nd\ne\nF')]);
    expect((await sync(a, b)).status).toBe('review');
    expect(a.peer(b).pending).toEqual(b.disk);
    expect(b.peer(a).pending).toEqual(a.disk);
    expect((await sync(b, a)).status).toBe('review');
    expect([a.writes, b.writes]).toEqual([0, 0]);
    expect(await a.resolve(b, ['local', 'remote'])).toEqual([['Notes', 2], ['Notes', 4]]);
    expect((await sync(b, a)).status).toBe('confirmed');
    await converged([a, b], 'A\nB1\nC\nD2\ne\nf');
    for (const [left, right] of [[a, c], [d, a], [c, a], [b, a]]) {
        expect((await sync(left, right)).status).toBe('confirmed');
    }
    await converged(group, 'A\nB1\nC\nD2\nE\nF');
}, 20000);

test('two members catch up multiple missed saves and retain the intermediate entry history', async () => {
    const [phone, tablet] = await editors(2, 'original');
    await phone.edit('missed first edit');
    await phone.edit('latest edit');
    expect(await sync(tablet, phone)).toEqual({ status: 'confirmed', payloads: 1 });
    await converged([phone, tablet], 'latest edit');
    for (const side of [phone, tablet]) {
        const entry = (await side.open()).getDefaultGroup().entries[0];
        expect(entry.history.map(item => item.fields.get('Notes'))).toEqual(['original', 'missed first edit']);
    }
    await tablet.edit('return edit');
    expect(await sync(tablet, phone)).toEqual({ status: 'confirmed', payloads: 1 });
    expect(await sync(phone, tablet)).toEqual({ status: 'confirmed', payloads: 0 });
    await converged([tablet, phone], 'return edit');
}, 15000);

test('an offline member adding a different entry cannot bring a deleted entry back', async () => {
    const [a, b] = await editors(2, 'obsolete');
    const local = await a.open();
    const original = local.getDefaultGroup().entries[0];
    local.move(original, null);
    a.disk = await local.save();
    const remote = await b.open();
    const created = remote.createEntry(remote.getDefaultGroup());
    created.fields.set('Notes', 'added offline');
    b.disk = await remote.save();

    expect((await sync(b, a)).status).toBe('confirmed');
    const writes = [a.writes, b.writes];
    expect(await sync(a, b)).toEqual({ status: 'confirmed', payloads: 0 });
    expect([a.writes, b.writes]).toEqual(writes);
    await converged([a, b], 'added offline');
    for (const side of [a, b]) {
        const db = await side.open();
        expect(db.getDefaultGroup().entries[0].uuid.id).toBe(created.uuid.id);
        expect(db.deletedObjects.map(item => item.uuid?.id)).toEqual([original.uuid.id]);
    }
}, 15000);

test('a relayed deletion and offline edit stay in review on both members across reconnects', async () => {
    const [source, a, b] = await editors(3, 'original');
    const db = await source.open();
    const id = db.getDefaultGroup().entries[0].uuid.id;
    db.move(db.getDefaultGroup().entries[0], null);
    source.disk = await db.save();
    await b.edit('edited offline');
    expect(await sync(source, a)).toEqual({ status: 'confirmed', payloads: 1 });
    expect(await sync(a, source)).toEqual({ status: 'confirmed', payloads: 0 });
    const relayed = await a.open();
    expect(relayed.getDefaultGroup().entries).toHaveLength(0);
    expect(relayed.deletedObjects.map(item => item.uuid?.id)).toEqual([id]);
    const deleted = a.disk.slice(0), edited = b.disk.slice(0);
    for (const [first, second] of [[a, b], [b, a]]) {
        expect((await sync(first, second)).status).toBe('review');
        expect(a.disk).toEqual(deleted);
        expect(b.disk).toEqual(edited);
        expect(a.peer(b).pending).toEqual(edited);
        expect(b.peer(a).pending).toEqual(deleted);
        expect([a.writes, b.writes]).toEqual([1, 0]);
    }
}, 15000);

test('offline edits to distinct fields of one entry converge and concurrent edits retain both copies', async () => {
    const [a, b] = await editors(2, 'original');
    const db = await a.open();
    const entry = db.getDefaultGroup().entries[0];
    entry.pushHistory();
    entry.fields.set('Title', 'Renamed');
    entry.times.lastModTime = new Date(entry.lastModTime + 1000);
    a.disk = await db.save();
    await b.edit('new notes');
    expect((await sync(a, b)).status).toBe('confirmed');
    await converged([a, b], 'new notes');
    for (const side of [a, b]) {
        expect((await side.open()).getDefaultGroup().entries[0].fields.get('Title')).toBe('Renamed');
    }
    await a.edit('left');
    await b.edit('right');
    const left = a.disk.slice(0), right = b.disk.slice(0);
    for (const [first, second] of [[a, b], [b, a]]) {
        expect((await sync(first, second)).status).toBe('review');
        expect(a.disk).toEqual(left);
        expect(b.disk).toEqual(right);
        expect(a.peer(b).pending).toEqual(right);
        expect(b.peer(a).pending).toEqual(left);
    }
    await b.resolve(a, ['local']);
    expect((await sync(a, b)).status).toBe('confirmed');
    await converged([a, b], 'right');
}, 15000);
