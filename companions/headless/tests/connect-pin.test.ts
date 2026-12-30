import { beforeAll, expect, test } from 'bun:test';
import { generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { publishRoster } from '@keewebx/mesh';
import { signMemberEdit, signOfflineGrant } from '@keewebx/sync/offline';
import { saveCatalogCopy } from '../src/catalog-backup';
import { pinConnectBackup } from '../src/connect-pin';
import { memberBackups } from '../src/member-backup';
import { openStore } from '../src/store';
import { createConnectFixture } from './connect-fixture';
import { kdbx } from './volume-kdbx.mjs';

let first: ArrayBuffer, second: ArrayBuffer;
beforeAll(async () => {
    first = await kdbx.save('Synthetic');
    second = await kdbx.save('Modified', first.slice(0));
});

test('only a joined owner and the exact source, network and current encrypted backup can be pinned', async () => {
    using env = await createConnectFixture(first);
    const { store, local, owner, target, current } = env;
    const pin = await pinConnectBackup(store, local, owner, target, current);
    expect(pin()).toBeUndefined();
    for (const patch of [{ sourceId: nonce() }, { networkId: nonce() }, { head: await hash(second) }]) {
        await expect(pinConnectBackup(store, local, owner, { ...target, ...patch }, current)).rejects.toThrow();
    }
    await expect(pinConnectBackup(store, local, { ...owner, roster: undefined }, target, current)).rejects.toThrow();
    await expect(pinConnectBackup(store, local, { ...owner, kind: 'headless' }, target, current)).rejects.toThrow();
    await expect(pinConnectBackup(store, local, { ...owner, ownerKey: local.publicKey }, target, current)).rejects.toThrow();
    await expect(pinConnectBackup({ ...store, pinChanges: undefined }, local, owner, target, current)).rejects.toThrow();
    await expect(pinConnectBackup({ ...store, memberEdits: undefined }, local, owner, target, current)).rejects.toThrow();
    await expect(pinConnectBackup(store, local, owner, target, async () => {})).rejects.toThrow();
    env.unpair();
    expect(pin).toThrow();
});

test('a roster guard failure permanently retires a pin, even if the prior state returns', async () => {
    using env = await createConnectFixture(first);
    const { store, local, owner, target } = env;
    let active = true;
    const pin = await pinConnectBackup(store, local, owner, target, () => {
        if (!active) throw Error('Revoked');
    });
    active = false;
    expect(pin).toThrow();
    active = true;
    expect(pin).toThrow();
});

for (const external of [false, true]) {
    test('a new owner backup expires an in-flight pin on ' + (external ? 'another' : 'the same') + ' connection', async () => {
        using env = await createConnectFixture(first);
        const { store, local, owner, target, current } = env;
        const write = external ? openStore(env.directory) : store;
        try {
            const pin = await pinConnectBackup(store, local, owner, target, current);
            const offer = { id: target.sourceId, name: 'Demo' };
            await saveCatalogCopy(write, local, owner, offer, second, current);
            await expect(pinConnectBackup(store, local, owner, target, current)).rejects.toThrow();
            await saveCatalogCopy(write, local, owner, offer, first, current);
            expect(pin).toThrow();
            const fresh = await pinConnectBackup(store, local, owner, target, current);
            expect(fresh()).toBeUndefined();
        } finally { if (external) write.close(); }
    });
}

test('a published member edit retires the owner backup while the owner is offline', async () => {
    using env = await createConnectFixture(first);
    const { store, local, owner, target, current, node, issuer } = env;
    const pin = await pinConnectBackup(store, local, owner, target, current);
    const author = await identity(await generateIdentity());
    const peer = { ...owner, key: author.publicKey, secret: nonce(), admission: nonce(), kind: 'mobile' } as const;
    const { roster } = await publishRoster(issuer, target.networkId, 2, [node, peer]);
    const grant = await signOfflineGrant(issuer, {
        ...target, roster: roster.signature, node: local.publicKey, recipient: author.publicKey, id: nonce(), name: 'Demo'
    }, true);
    const edit = await signMemberEdit(author, grant, target.head, second);
    await memberBackups(store, local)!.save(grant, edit, second, current, [grant]);
    expect(pin).toThrow();
    await expect(pinConnectBackup(store, local, owner, target, current)).rejects.toThrow();
});

test('a queued owner-only edit blocks stale fills until the acknowledged merge is backed up', async () => {
    using env = await createConnectFixture(first);
    const { store, local, owner, target, current, node, issuer } = env;
    const author = await identity(await generateIdentity());
    const peer = { ...owner, key: author.publicKey, secret: nonce(), admission: nonce(), kind: 'mobile' } as const;
    const { roster } = await publishRoster(issuer, target.networkId, 2, [node, peer]);
    const grant = await signOfflineGrant(issuer, {
        ...target, roster: roster.signature, node: local.publicKey, recipient: author.publicKey, id: nonce(), name: 'Demo'
    });
    const edit = await signMemberEdit(author, grant, target.head, second);
    const backups = memberBackups(store, local)!;
    await backups.save(grant, edit, second, current, [grant]);
    expect(store.memberEdits!.tip(grant, target.head)).toBeUndefined();
    await expect(pinConnectBackup(store, local, owner, target, current)).rejects.toThrow();
    const pending = await backups.pending(grant, current);
    pending!.acknowledge(edit.head);
    await expect(pinConnectBackup(store, local, owner, target, current)).rejects.toThrow();
    await saveCatalogCopy(store, local, owner, { id: target.sourceId, name: 'Demo' }, second, current);
    const newPin = await pinConnectBackup(store, local, owner, { ...target, head: edit.head }, current);
    expect(newPin()).toBeUndefined();
});

test('a write racing asynchronous verification cannot return a usable pin', async () => {
    using env = await createConnectFixture(first);
    const { store, local, owner, target, current } = env;
    const racing = {
        ...store,
        async read(vaultId: string, revisionId: string) {
            const snapshot = await store.read(vaultId, revisionId);
            await saveCatalogCopy(store, local, owner, { id: target.sourceId, name: 'Demo' }, second, current);
            return snapshot;
        }
    };
    await expect(pinConnectBackup(racing, local, owner, target, current)).rejects.toThrow();
});

test('an authenticated catalog record without a KDBX header is ineligible', async () => {
    using env = await createConnectFixture(new ArrayBuffer(64));
    const { store, local, owner, target, current } = env;
    await expect(pinConnectBackup(store, local, owner, target, current)).rejects.toThrow();
});
