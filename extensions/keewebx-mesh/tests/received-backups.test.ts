import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { hash } from '@keewebx/crypto';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { OfflineOffer } from '../offline-vaults';
import type { Device, Peer } from '../store';
import type { ReportedMember } from '../vault-reports';
import { container } from './mesh-dom';

const mesh = { networkId: 'mesh', ownerKey: 'phone', roster: true } as const;
const owner: Device = { ...mesh, key: 'phone', secret: 'phone-link', name: 'iPhone' };
const node: Device = { ...mesh, key: 'mini', secret: 'mini-link', name: 'Mac mini', kind: 'headless' };
const laptop: Device = { ...mesh, key: 'laptop', secret: 'laptop-link', name: 'Laptop', kind: 'desktop' };
const file = { id: 'received', db: {}, editSeq: 0 } as FileModel;
const vault = 'work-root';
const id = await offerId(owner, vault);
const source = { id, owner: await ownerTag(owner, id) };
const bytes = new ArrayBuffer(64);
const head = await hash(bytes);
const backup: OfflineOffer = {
    owner, node, grant: { id, head, owner: owner.key, node: node.key, recipient: 'ipad', networkId: mesh.networkId,
        name: 'Work', sourceId: 'node-offer', signature: 'verified', roster: 'current' }
};
const model = { fileInfos: { get: () => ({ shareSource: source }) } } as unknown as AppModel;
let peer: Peer;
let directory: Device[];
let offers: readonly OfflineOffer[];
let reports: readonly ReportedMember[];
let draft: boolean;
let openHead: string;
const online = new Set<string>();
let ownerConfirmed: boolean;
let root: Element;
let reportReady: ReturnType<typeof Promise.withResolvers<void>>;

// The received copy has one direct editor link. The other browsers are
// reported by the owner and the backup evidence comes from the node.
const reportedMembers = mock(() => reports);
const sync = {
    config: { enabled: true }, deviceListVersion: 0,
    receiptVersion: () => 'saved',
    async openedContentHash() {
        reportReady.resolve();
        return openHead;
    },
    status: (_file: FileModel, { key }: Pick<Peer, 'key'>) => {
        if (key !== owner.key) throw Error('unexpected editor link');
        return online.has(key) && ownerConfirmed ? 'confirmed' : undefined;
    },
    peerSessions: {
        status: (key: string) => online.has(key) ? 'online' : 'disconnected',
        confirmed: () => false,
        vaultReports: { members: reportedMembers }
    },
    offlineVaults: { backups: () => offers }
};
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('../host', () => ({
    eligible: () => true, ownsVault: () => false, hasSavedVersion: () => true, recoveryGuard: mock()
}));
mock.module('app/vault-sync-host', () => ({ vaultRoot: () => vault }));
mock.module('app/pending-drafts', () => ({ hasPendingDrafts: () => draft }));
mock.module('storage', () => ({ Storage: {} }));
const store = await import('../store');
spyOn(store, 'cacheDb').mockResolvedValue({} as IDBDatabase);
spyOn(store, 'devices').mockImplementation(async () => directory);
spyOn(await import('../revisions/report'), 'savedReport').mockImplementation(async () => ({
    record: { peers: [peer] }, bytes
}));
spyOn(await import('../revisions/report'), 'unsavedReport').mockImplementation(async () => ({
    record: { peers: [peer] }
}));
spyOn(await import('../revisions/report-changes'), 'watchReport').mockReturnValue(() => {});
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text)
}));
const { VaultDeviceStatus } = await import('../vault-status');

beforeEach(() => {
    root = container();
    sync.deviceListVersion = 0;
    reportReady = Promise.withResolvers<void>();
    peer = { key: owner.key, secret: 'vault-link', name: owner.name, source, head, confirmed: 123 };
    directory = [owner, node];
    offers = [backup];
    reports = [];
    reportedMembers.mockClear();
    draft = false;
    openHead = head;
    ownerConfirmed = true;
    online.clear();
    online.add(node.key);
});
afterEach(() => act(() => render(null, root)));

async function show() {
    await act(() => render(h(VaultDeviceStatus, { model, file }), root));
    // Wait for the last asynchronous lookup in useVaultReport without a fixed delay.
    await act(() => reportReady.promise);
    expect(root.textContent).not.toContain('Could not update sync data');
}

async function changeDirectory(devices: Device[]) {
    directory = devices;
    sync.deviceListVersion++;
    reportReady = Promise.withResolvers<void>();
    await show();
}

function summary() {
    return root.getElementsByTagName('summary')[0]?.textContent;
}

test('a later member counts after sharing, and confirms only when the owner reports this version', async () => {
    online.add(owner.key);
    online.add(laptop.key);
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    await changeDirectory([owner, node, laptop]);
    expect(root.textContent).not.toContain(laptop.name);
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    reports = [{ device: node }, { device: laptop }];
    await show();
    expect(reportedMembers).toHaveBeenLastCalledWith(id, owner, directory);
    expect(root.textContent).toContain(laptop.name);
    expect(root.textContent).toContain('Waiting for vault confirmation');
    expect(summary()).toBe('Mesh · 2 of 3 confirmed');
    reports = [{ device: node }, { device: laptop, head, confirmed: 123 }];
    await show();
    expect(summary()).toBe('Mesh · 3 of 3 confirmed');
    expect(root.getElementsByTagName('strong')).toHaveLength(3);
    expect(root.textContent).not.toContain('Retry connection');
    reports = [{ device: node }];
    await show();
    expect(root.textContent).not.toContain(laptop.name);
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
});

test('the owner can confirm a browser with no direct route or Headless node on the recipient', async () => {
    online.add(owner.key);
    directory = [owner, laptop];
    offers = [];
    reports = [{ device: laptop, head, confirmed: 123 }];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    expect(root.textContent).toContain('Not connected');
    expect(root.textContent).not.toContain('Waiting for the other device');
    expect(root.getElementsByTagName('time')).toHaveLength(2);
    reports = [{ device: laptop, head: 'old', confirmed: 123 }];
    await show();
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    expect(root.textContent).toContain('Last confirmation was for a different version');
    reports = [{ device: laptop, head, confirmed: 123 }];
    draft = true;
    await show();
    expect(summary()).toBe('Mesh · 0 of 2 confirmed');
    expect(root.textContent).toContain('Unsaved changes');
});

test('a listed node remains unconfirmed until it supplies its own matching snapshot', async () => {
    online.add(owner.key);
    reports = [{ device: node }];
    offers = [];
    await show();
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    expect(root.textContent).toContain('Backup not confirmed');
    offers = [backup];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    offers = [];
    await show();
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    expect(root.textContent).not.toContain('Backup confirmed for this version');
});

test('replaced browser data cannot confirm any member against the still-open version', async () => {
    online.add(owner.key);
    directory = [owner, node, laptop];
    reports = [{ device: laptop, head, confirmed: 123 }];
    openHead = 'another-version';
    await show();
    expect(summary()).toBe('Mesh · 0 of 3 confirmed');
    expect(root.textContent).not.toContain('Backup confirmed for this version');
    const times = Array.from(root.getElementsByTagName('time'));
    expect(times).toHaveLength(2);
    for (const time of times) {
        expect(time.parentNode?.textContent).toContain('Last confirmed');
        expect(time.parentNode?.textContent).not.toContain('Waiting');
    }
});

test('a returning device needs a fresh vault receipt, and its old timestamp stays on the history label', async () => {
    reports = [{ device: node }];
    offers = [];
    online.delete(node.key);
    online.add(owner.key);
    ownerConfirmed = false;
    await show();

    expect(summary()).toBe('Mesh · 0 of 2 confirmed');
    expect(root.textContent).toContain('Waiting for vault confirmation');
    expect(root.textContent).toContain('Backup not confirmed');
    const timestamp = () => root.getElementsByTagName('time')[0];
    expect(timestamp().parentNode?.textContent).toContain('This version last confirmed');
    expect(timestamp().parentNode?.textContent).not.toContain('Waiting');
    expect(timestamp().getAttribute('dateTime')).toBe(new Date(123).toISOString());

    online.add(node.key);
    await show();
    expect(summary()).toBe('Mesh · 0 of 2 confirmed');
    ownerConfirmed = true;
    await show();
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    expect(timestamp().parentNode?.textContent).toContain('Confirmed');
    expect(root.textContent).not.toContain('This version last confirmed');
    offers = [backup];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
});

test('a received vault counts the matching node while its original owner is offline', async () => {
    await show();
    expect(root.textContent).toContain(owner.name);
    expect(root.textContent).toContain('Waiting for the other device');
    expect(root.textContent).toContain(node.name);
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    online.add(owner.key);
    ownerConfirmed = false;
    await show();
    expect(root.textContent).toContain('Waiting for vault confirmation');
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    ownerConfirmed = true;
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
});

test('a changed or withdrawn catalog entry updates the count without a new vault save', async () => {
    online.add(owner.key);
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    offers = [{ ...backup, grant: { ...backup.grant, head: await hash(new ArrayBuffer(32)) } }];
    await show();
    expect(root.textContent).toContain('Backup is for a different version');
    expect(root.textContent).not.toContain('Backup confirmed for this version');
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    offers = [];
    await show();
    expect(root.textContent).not.toContain(node.name);
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('a local rename uses the current device label, not the name captured in the offer', async () => {
    await show();
    await changeDirectory([owner, { ...node, name: 'Studio backup' }]);
    expect(root.textContent).toContain('Studio backup');
    expect(root.textContent).not.toContain(node.name);
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
});

test('a disconnected node cannot confirm a received copy from a lingering offer', async () => {
    online.add(owner.key);
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    online.delete(node.key);
    await show();
    expect(root.textContent).toContain('Backup not confirmed');
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
});

test('pairing the node again cannot reuse the previous connection’s confirmation', async () => {
    online.add(owner.key);
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    await changeDirectory([owner, { ...node, secret: 'new-link' }]);
    expect(root.textContent).not.toContain(node.name);
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('a same-named offer for another vault never selects this node', async () => {
    online.add(owner.key);
    offers = [{ ...backup, grant: { ...backup.grant, id: await offerId(owner, 'another-root') } }];
    await show();
    expect(root.textContent).not.toContain(node.name);
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test.each([
    ['missing provenance', { source: undefined }],
    ['different owner', { source: { ...source, owner: 'another-owner' } }],
    ['different vault', { source: { ...source, id: 'another-offer' } }],
    ['waiting for consent', { awaitingConsent: true }],
    ['paused', { paused: true }],
    ['removed', { removed: true }]
] as const)('a cached offer cannot restore an inactive or unrelated source (%s)', async (_, changes) => {
    directory = [owner, laptop, node];
    reports = [{ device: laptop, head, confirmed: 123 }];
    Object.assign(peer, changes);
    await show();
    expect(root.textContent).toContain(peer.removed ? 'Sharing stopped' : 'Received');
    expect(root.textContent).not.toContain(node.name);
    expect(root.textContent).not.toContain(laptop.name);
    expect(reportedMembers).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain('Backup confirmed for this version');
});

test('only the nodes offering this vault count, even with identical display names', async () => {
    const second = { ...node, key: 'server', secret: 'server-link' };
    online.add(second.key);
    directory = [owner, node, second, { ...node, key: 'unrelated', secret: 'unrelated-link' }];
    const other = { owner, node: second, grant: { ...backup.grant, node: second.key, head: 'previous' } };
    offers = [backup, other, backup];
    await show();
    expect(summary()).toBe('Mesh · 1 of 3 confirmed');
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(root.textContent).toContain('Backup is for a different version');
    offers = [backup, { ...other, grant: { ...other.grant, head } }];
    await show();
    expect(summary()).toBe('Mesh · 2 of 3 confirmed');
});
