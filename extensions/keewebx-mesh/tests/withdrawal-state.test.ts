import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { ownerTag } from '@keewebx/sync/catalog';
import { withdrawnByOwner } from '../withdrawal-state';

const owner = { key: nonce(), secret: nonce(), name: 'Desk' };
const id = nonce();
const source = { id, owner: await ownerTag(owner, id) };

test('offline, local pause, no grant and a different member stopping are not owner withdrawal', async () => {
    for (const peers of [[], [owner], [{ ...owner, paused: true }], [{ ...owner, key: nonce(), removed: true }]]) {
        expect(await withdrawnByOwner(source, { peers })).toBe(false);
    }
});

test('the source tag must match a stopped grant even if another member has the same name', async () => {
    const peers = [{ ...owner, key: nonce() }, { ...owner, name: 'Renamed', removed: true, paused: true }];
    expect(await withdrawnByOwner(source, { peers })).toBe(true);
    expect(await withdrawnByOwner({ ...source, id: nonce() }, { peers })).toBe(false);
});
