import { expect, mock, spyOn, test } from 'bun:test';
import { encode, generateIdentity, hash, identity, nonce } from '@keewebx/crypto';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import type { FileModel } from 'models/file-model';
import type { Device, VaultState } from '../store';
import { signEditorPolicy, type EditorPolicy } from '../editor-policy';

test('a recipient can relay owner grants and revocations but cannot replay or forge an editor list', async () => {
    const signer = () => generateIdentity().then(identity);
    const [owner, local, relay, editor, outsider] = await Promise.all(Array.from({ length: 5 }, signer));
    const network = { networkId: nonce(), ownerKey: owner.publicKey };
    const devices: Device[] = [owner, relay, editor, outsider].map(({ publicKey: key }, index) => ({
        ...network, key, name: String(index), secret: nonce(), roster: true, admission: index ? nonce() : undefined
    }));
    const root = nonce(), vault = await hash(encode('vault', root).buffer);
    const id = await offerId(devices[0], root);
    const source = { id, owner: await ownerTag(devices[0], id) };
    const members = [{ key: local.publicKey, admission: nonce(), id },
        ...devices.slice(1).map(d => ({ key: d.key, admission: d.admission!, id: nonce() }))];
    const roster = { ...network, version: 1, members };
    const transfers: { transfer: { offer: object } }[] = [];
    const record: VaultState = { peers: [{ ...devices[0], source, scope: vault }] };
    mock.module('app/vault-sync-host', () => ({ vaultRoot: () => root }));
    mock.module('../records', () => ({ receivedStatusKey() {}, vaultStateKey() {} }));
    mock.module('../store', () => ({
        deviceDirectory: () => ({ devices, network, rosterVersion: 1 }),
        storedRoster: () => ({ roster, transfers }), deviceIdentity: () => local,
        grantSecret: (scope: string, secret: string) => hash(encode('grant', scope, secret).buffer),
        state: () => structuredClone(record),
        update: (_id: string, apply: (live: VaultState) => void) => apply(record),
        assertEditorRoster() {}, assertDeviceLinks() {}, removalId() {}, withdrawalKey() {}, withdrawals() {}
    }));
    const { EditorLinks, editorSecret }: typeof import('../editor-links') = require('../editor-links');
    const file = { id: nonce() } as FileModel;
    let open = true;
    const links = new EditorLinks(() => open ? [file] : [], () => source, () => open, () => {},
        () => [{ id: file.id, shareSource: source }]);
    // Wait for verification and queued reconciliation even when a rejected message has no observable effect.
    const tasks = links as unknown as { receive(): Promise<void>; running: boolean };
    const receive = spyOn(tasks, 'receive');
    let channel = links.session(devices[1], () => true)!;
    channel.ready(async () => {});
    async function deliver(policy: EditorPolicy) {
        channel!.message(vault, new TextEncoder().encode(JSON.stringify(policy)).buffer);
        await Promise.allSettled([receive.mock.results.at(-1)!.value]);
        while (tasks.running) await Bun.sleep(1);
    }
    const fields = { networkId: network.networkId, vault, ownerAdmission: null, version: 1, members: members.slice(0, 3) };
    const original = await signEditorPolicy(owner, fields);
    await deliver(original);
    const active = () => record.peers.filter(p => p.editor && !p.paused).map(p => p.key).sort();
    expect(active()).toEqual([relay.publicKey, editor.publicKey].sort());
    const peer = record.peers.find(p => p.key === editor.publicKey)!;
    expect(await editorSecret(record, peer, source, root, vault)).toHaveLength(64);
    record.peers[0].paused = true;
    await expect(editorSecret(record, peer, source, root, vault)).rejects.toThrow();
    delete record.peers[0].paused;

    const revoke = await signEditorPolicy(owner, { ...fields, version: 2, members: members.slice(0, 2) });
    await deliver(revoke);
    expect(peer.removed).toBe(true);
    expect(active()).toEqual([relay.publicKey]);
    await expect(editorSecret(record, peer, source, root, vault)).rejects.toThrow();
    // Clear the in-memory policy cache so replay protection has to use the saved decision.
    channel.closed();
    links.reset();
    channel = links.session(devices[1], () => true)!;
    channel.ready(async () => {});
    await deliver(original);
    await deliver({ ...original, version: 3 });
    expect(record.editorPolicy).toEqual(revoke);
    expect(active()).toEqual([relay.publicKey]);

    // A complete withdrawal can be delivered by another removed editor.
    const other = links.session(devices[2], () => true)!;
    const forwarded: EditorPolicy[] = [];
    other.ready(async (_id, bytes) => { forwarded.push(JSON.parse(new TextDecoder().decode(bytes))); });
    const noEditors = await signEditorPolicy(owner, { ...fields, version: 3, members: [] });
    const retained = new ArrayBuffer(12);
    peer.pending = retained;
    await deliver(noEditors);
    expect(active()).toEqual([]);
    expect(record.editorPolicy).toEqual(noEditors);
    expect(forwarded.at(-1)).toEqual(noEditors);
    expect(peer.pending).toBe(retained);
    expect(record.peers[0].removed).toBeUndefined();
    await deliver(original);
    expect(active()).toEqual([]);
    // A re-grant never discloses the new list to previous editors.
    const regrant = await signEditorPolicy(owner, { ...fields, version: 4, members: members.slice(0, 2) });
    await deliver(regrant);
    expect(active()).toEqual([relay.publicKey]);
    expect(forwarded.at(-1)).toEqual(noEditors);
    // A former editor may have missed the entire withdrawal while offline.
    // A new connection must still get the signed withdrawal, never the new list.
    other.closed();
    links.reset();
    channel = links.session(devices[1], () => true)!;
    channel.ready(async () => {});
    const returning = links.session(devices[2], () => true)!;
    const afterRestart: EditorPolicy[] = [];
    returning.ready(async (_id, bytes) => { afterRestart.push(JSON.parse(new TextDecoder().decode(bytes))); });
    while (tasks.running) await Bun.sleep(1);
    expect(afterRestart).toEqual([noEditors]);
    expect(record.editorPolicy).toEqual(regrant);
    expect(active()).toEqual([relay.publicKey]);
    returning.closed();
    // A withdrawal received in the catalog while the copy is closed must
    // survive a new session before that copy is next unlocked.
    open = false;
    // We also missed the intervening addition of a different recipient.
    // The current signed decision still removes us from our pinned vault.
    const closedStop = await signEditorPolicy(owner, { ...fields, version: 6, members: [members[3]] });
    await deliver(closedStop);
    links.reset();
    expect(record.editorPolicy).toEqual(closedStop);
    expect(active()).toEqual([]);
    expect(peer.pending).toBe(retained);
    open = true;
    channel = links.session(devices[1], () => true)!;
    channel.ready(async () => {});
    await deliver(regrant);
    expect(active()).toEqual([]);

    // Transferring network ownership keeps the vault owner and pair
    // secrets but changes the former network owner's admission.
    const former = { key: owner.publicKey, admission: nonce(), id: nonce() };
    const successor = members.pop()!;
    network.ownerKey = roster.ownerKey = successor.key;
    for (const device of devices) Object.assign(device, network);
    devices[0].admission = former.admission;
    delete devices[3].admission;
    members.push(former);
    const renewed = await signEditorPolicy(owner, { ...fields, ownerAdmission: former.admission,
        version: 7, members: members.slice(0, 2) });
    await deliver(renewed);
    expect(active()).toEqual([]);
    transfers.push({ transfer: { offer: { ...network, from: former.key, former,
        to: successor.key, toAdmission: successor.admission } } });
    await deliver(renewed);
    expect(record.editorPolicy).toEqual(renewed);
    expect(active()).toEqual([relay.publicKey]);
    await deliver(closedStop);
    expect(active()).toEqual([relay.publicKey]);
    record.peers[0].paused = record.peers[0].removed = true;
    await deliver(await signEditorPolicy(owner, { ...fields, ownerAdmission: former.admission, version: 8 }));
    expect(record.editorPolicy).toEqual(renewed);
    await expect(editorSecret(record, record.peers.find(p => p.key === relay.publicKey)!, source, root, vault))
        .rejects.toThrow();
    channel.closed();
    links.reset();
});
