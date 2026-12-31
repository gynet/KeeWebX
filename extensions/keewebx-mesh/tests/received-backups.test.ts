import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { h, render, type ComponentChildren } from 'preact';
import { act } from 'preact/test-utils';
import { hash } from '@keewebx/crypto';
import { offerId, ownerTag } from '@keewebx/sync/catalog';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { OfflineOffer, OfflineVaults } from '../offline-vaults';
import type { Device, Peer, VaultState } from '../store';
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
const otherVersion = { ...backup, grant: { ...backup.grant, head: await hash(new ArrayBuffer(32)) } };
let localVault: VaultState | undefined;
const model = { files: [file], fileInfos: { get: () => ({ shareSource: localVault ? undefined : source }) } } as unknown as AppModel;
const stored = new Set<string>();
let peer: Peer;
let directory: Device[];
let offers: readonly OfflineOffer[];
let reports: readonly ReportedMember[];
let draft: boolean;
let openHead: string;
const online = new Set<string>();
const unanswered = new Set<string>();
let ownerConfirmed: boolean;
let root: Element;
let reportReady: ReturnType<typeof Promise.withResolvers<void>>;

// The received copy has one direct editor link. The other browsers are
// reported by the owner and the backup evidence comes from the node.
const reportedMembers = mock(() => [...reports]);
const reportedNode = mock(() => false);
const memberBackups = new Map<string, ReturnType<OfflineVaults['memberStatus']>>();
const memberStatus = mock((key: string, offer: string, version: string) =>
    offer === id && version === head ? memberBackups.get(key) : undefined);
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
        unconfirmed: (key: string) => unanswered.has(key),
        status: (key: string) => online.has(key) ? 'online' : 'disconnected',
        confirmed: (key: string, current: FileModel, version: string) => current === file && version === head && stored.has(key),
        vaultReports: { members: reportedMembers }
    },
    offlineVaults: { backups: () => offers, memberStatus, reportedNode }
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
    record: localVault ?? { peers: [peer] }, bytes
}));
spyOn(await import('../revisions/report'), 'unsavedReport').mockImplementation(async () => ({
    record: { peers: [peer] }
}));
spyOn(await import('../revisions/report-changes'), 'watchReport').mockReturnValue(() => {});
mock.module('ui-kit/anchored-dialog', () => ({
    AnchoredDialog: ({ children }: { children: ComponentChildren }) => h('dialog', {}, children)
}));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text)
}));
const { VaultDeviceStatus } = await import('../vault-status');

beforeEach(() => {
    root = container();
    localVault = undefined;
    stored.clear();
    sync.deviceListVersion = 0;
    reportReady = Promise.withResolvers<void>();
    peer = { key: owner.key, secret: 'vault-link', name: owner.name, source, head, confirmed: 123 };
    directory = [owner, node];
    offers = [backup];
    reports = [];
    reportedMembers.mockClear();
    reportedNode.mockImplementation(() => false);
    memberBackups.clear();
    memberStatus.mockClear();
    draft = false;
    openHead = head;
    ownerConfirmed = true;
    unanswered.clear();
    online.clear();
    online.add(node.key);
});
afterEach(() => act(() => render(null, root)));

const onIndicator = mock();
async function show(active = true) {
    await act(() => render(h(VaultDeviceStatus, { model, file, active, onIndicator }), root));
    // Wait for the last asynchronous lookup in useVaultReport without a fixed delay.
    await act(async () => { await reportReady.promise; });
    expect(root.textContent).not.toContain('Could not update sync data');
    const trigger = summaryButton();
    if (trigger && !root.getElementsByTagName('dialog').length) await act(() => trigger.click());
}

async function changeDirectory(devices: Device[]) {
    directory = devices;
    sync.deviceListVersion++;
    reportReady = Promise.withResolvers<void>();
    await show();
}

function summaryButton() {
    return Array.from(root.getElementsByTagName('button')).find(button => button.getAttribute('aria-haspopup') === 'dialog');
}

function summary() {
    return summaryButton()?.getAttribute('title');
}

function status() {
    return summaryButton()?.getAttribute('data-status');
}

test('inactive vaults keep just an indicator and never inherit an open dialog', async () => {
    online.add(owner.key);
    await show(false);
    expect(root.textContent).toBe('');
    expect(onIndicator).toHaveBeenLastCalledWith(file, { status: 'confirmed', label: 'Mesh · 1 of 1 confirmed · Mesh · Backups 1 of 1' });
    await show();
    expect(root.getElementsByTagName('dialog')).toHaveLength(1);
    online.delete(node.key);
    await show();
    expect(status()).toBe('confirmed');
    expect(onIndicator).toHaveBeenLastCalledWith(file, expect.objectContaining({ status: 'waiting' }));
    await show(false);
    expect(root.textContent).toBe('');
    await act(() => render(null, root));
    expect(onIndicator).toHaveBeenLastCalledWith(file, undefined);
});

test('a backup-only vault has a backup summary and no editor count', async () => {
    localVault = { peers: [], copyGrants: [{ key: node.key, id: await offerId(node, vault) }] };
    await show();
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    expect(status()).toBe('waiting');
    expect(root.textContent).toContain('Backup not confirmed');
    expect(root.textContent).not.toContain('0 of 0');
    stored.add(node.key);
    await show();
    expect(summary()).toBe('Mesh · Backups 1 of 1');
    expect(status()).toBe('confirmed');
    expect(root.textContent).toContain('Backup confirmed for this version');
});

test('a legacy pending branch takes priority over a confirmed backup', async () => {
    localVault = {
        peers: [{ key: node.key, secret: 'node-link', name: node.name, pending: bytes, pendingHead: head }],
        copyGrants: [{ key: node.key, id: await offerId(node, vault), sync: true }]
    };
    stored.add(node.key);
    await show();
    expect(summary()).toBe('Mesh · Review changes');
    expect(status()).toBe('review');
    expect(root.textContent).toContain('Review changes in the vault');
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(root.textContent).not.toContain('0 of 0');
});

test('editor confirmations survive an offline node and still yield to conflicts', async () => {
    online.add(owner.key);
    directory = [owner, node, laptop];
    reports = [{ device: node }, { device: laptop, head, confirmed: 123 }];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    expect(root.textContent).toContain('Backup confirmed for this version');
    online.delete(node.key);
    offers = [];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    expect(status()).toBe('confirmed');
    expect(root.textContent).toContain('Backup not confirmed');
    expect(Array.from(root.getElementsByTagName('strong'), row => row.textContent)).toEqual([owner.name, laptop.name, node.name]);
    peer.pending = bytes;
    await changeDirectory(directory);
    expect(summary()).toBe('Mesh · Review changes');
    expect(status()).toBe('review');
    expect(root.textContent).toContain('Backup not confirmed');
});

test('a later member counts after sharing, and confirms only when the owner reports this version', async () => {
    online.add(owner.key);
    online.add(laptop.key);
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    await changeDirectory([owner, node, laptop]);
    expect(root.textContent).not.toContain(laptop.name);
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    reports = [{ device: node }, { device: laptop }];
    await show();
    expect(reportedMembers).toHaveBeenLastCalledWith(id, owner, directory);
    expect(root.textContent).toContain(laptop.name);
    expect(root.textContent).toContain('Waiting for vault confirmation');
    expect(summary()).toBe('Mesh · 1 of 2 confirmed');
    reports = [{ device: node }, { device: laptop, head, confirmed: 123 }];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    expect(root.getElementsByTagName('strong')).toHaveLength(3);
    expect(root.textContent).not.toContain('Retry connection');
    reports = [{ device: node }];
    await show();
    expect(root.textContent).not.toContain(laptop.name);
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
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
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    expect(root.textContent).toContain('Backup not confirmed');
    offers = [backup];
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    offers = [];
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    expect(root.textContent).not.toContain('Backup confirmed for this version');
});

test('replaced browser data cannot confirm any member against the still-open version', async () => {
    online.add(owner.key);
    directory = [owner, node, laptop];
    reports = [{ device: laptop, head, confirmed: 123 }];
    openHead = 'another-version';
    await show();
    expect(summary()).toBe('Mesh · 0 of 2 confirmed');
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

    expect(summary()).toBe('Mesh · 0 of 1 confirmed');
    expect(root.textContent).toContain('Waiting for vault confirmation');
    expect(root.textContent).toContain('Backup not confirmed');
    const timestamp = () => root.getElementsByTagName('time')[0];
    expect(timestamp().parentNode?.textContent).toContain('This version last confirmed');
    expect(timestamp().parentNode?.textContent).not.toContain('Waiting');
    expect(timestamp().getAttribute('dateTime')).toBe(new Date(123).toISOString());

    online.add(node.key);
    await show();
    expect(summary()).toBe('Mesh · 0 of 1 confirmed');
    ownerConfirmed = true;
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    expect(timestamp().parentNode?.textContent).toContain('Confirmed');
    expect(root.textContent).not.toContain('This version last confirmed');
    offers = [backup];
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('a received vault shows its backup without confirming the offline original owner', async () => {
    await show();
    expect(root.textContent).toContain(owner.name);
    expect(root.textContent).not.toContain('Waiting for the other device');
    expect(root.textContent).toContain('Original owner · iPhone');
    expect(status()).toBe('confirmed');
    expect(root.textContent).toContain(node.name);
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(summary()).toBe('Mesh · Backups 1 of 1');
    online.add(owner.key);
    ownerConfirmed = false;
    await show();
    expect(root.textContent).toContain('Waiting for vault confirmation');
    expect(summary()).toBe('Mesh · 0 of 1 confirmed');
    ownerConfirmed = true;
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('a changed or withdrawn catalog entry only updates the backup row without a new vault save', async () => {
    online.add(owner.key);
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    offers = [otherVersion];
    await show();
    expect(root.textContent).toContain('The vault owner’s backup differs from your version');
    expect(root.textContent).not.toContain('Backup confirmed for this version');
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    offers = [];
    await show();
    expect(root.textContent).not.toContain(node.name);
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('a member backup is independent of sync with the vault owner', async () => {
    offers = [otherVersion];
    await show();
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    expect(root.textContent).toContain('The vault owner’s backup differs from your version');
    expect(memberStatus).toHaveBeenCalledWith(node.key, id, head);

    memberBackups.set(node.key, 'sending');
    await show();
    expect(root.textContent).toContain('Backing up your version…');
    expect(onIndicator).toHaveBeenLastCalledWith(file, expect.objectContaining({ status: 'syncing' }));
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    memberBackups.set(node.key, 'failed');
    await show();
    expect(root.textContent).toContain('Could not back up your version');
    expect(onIndicator).toHaveBeenLastCalledWith(file, expect.objectContaining({ status: 'failed' }));
    expect(summary()).toBe('Mesh · Backups 0 of 1');

    memberBackups.set(node.key, 'stored');
    await show();
    expect(root.textContent).toContain('Your version is backed up');
    const row = Array.from(root.getElementsByTagName('details')).find(item => item.hasAttribute('data-backup'));
    expect(row?.getAttribute('data-backup')).toBe('confirmed');
    expect(root.textContent).not.toContain('Waiting for the other device');
    expect(root.textContent).toContain('Original owner · iPhone');
    expect(status()).toBe('confirmed');
    expect(root.textContent).not.toContain('Backup confirmed for this version');
    expect(summary()).toBe('Mesh · Backups 1 of 1');
    online.add(owner.key);
    ownerConfirmed = false;
    await show();
    expect(root.textContent).toContain('Original owner · Waiting for vault confirmation');
    expect(summary()).toBe('Mesh · 0 of 1 confirmed');
    ownerConfirmed = true;
    await show();
    expect(root.textContent).toContain('Original owner · Confirmed');
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');

    memberStatus.mockClear();
    offers = [backup];
    await show();
    expect(memberStatus).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(root.textContent).not.toContain('Your version is backed up');
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('a disconnected node, a cleared receipt or a withdrawn offer cannot confirm the member version', async () => {
    offers = [otherVersion];
    reports = [{ device: node }];
    memberBackups.set(node.key, 'stored');
    await show();
    expect(summary()).toBe('Mesh · Backups 1 of 1');

    memberStatus.mockClear();
    online.delete(node.key);
    await show();
    expect(memberStatus).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Backup not confirmed');
    expect(summary()).toBe('Mesh · Backups 0 of 1');

    memberBackups.clear();
    online.add(node.key);
    await show();
    expect(root.textContent).toContain('The vault owner’s backup differs from your version');
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    memberStatus.mockClear();
    memberBackups.set(node.key, 'stored');
    offers = [];
    await show();
    expect(memberStatus).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Backup not confirmed');
    expect(summary()).toBe('Mesh · Backups 0 of 1');
});

test('a member backup receipt cannot confirm a draft', async () => {
    offers = [otherVersion];
    memberBackups.set(node.key, 'stored');
    await show();
    expect(summary()).toBe('Mesh · Backups 1 of 1');

    memberStatus.mockClear();
    draft = true;
    await show();
    expect(root.textContent).toContain('Unsaved changes');
    expect(root.textContent).not.toContain('Your version is backed up');
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    expect(memberStatus).not.toHaveBeenCalled();
});

test('a member backup receipt cannot confirm an open version replaced in another tab', async () => {
    offers = [otherVersion];
    memberBackups.set(node.key, 'stored');
    openHead = 'replaced';
    await show();
    expect(root.textContent).toContain('Backup not confirmed');
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    expect(memberStatus).not.toHaveBeenCalled();
});

test('two nodes with the same name acknowledge the member version independently', async () => {
    const second = { ...node, key: 'second', secret: 'new-link' };
    directory = [owner, node, second];
    online.add(second.key);
    offers = [otherVersion, { ...otherVersion, node: second, grant: { ...otherVersion.grant, node: second.key } }];
    memberBackups.set(second.key, 'stored');
    memberBackups.set(node.key, 'failed');
    await show();
    expect(root.textContent).toContain('Your version is backed up');
    expect(root.textContent).toContain('Could not back up your version');
    expect(summary()).toBe('Mesh · Backups 1 of 2');
});

test('a local rename uses the current device label, not the name captured in the offer', async () => {
    await show();
    await changeDirectory([owner, { ...node, name: 'Studio backup' }]);
    expect(root.textContent).toContain('Studio backup');
    expect(root.textContent).not.toContain(node.name);
    expect(summary()).toBe('Mesh · Backups 1 of 1');
});

test('a disconnected node cannot confirm a received copy from a lingering offer', async () => {
    online.add(owner.key);
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
    online.delete(node.key);
    await show();
    expect(root.textContent).toContain('Backup not confirmed');
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
});

test('pairing the node again cannot reuse the previous connection’s confirmation', async () => {
    online.add(owner.key);
    await show();
    expect(summary()).toBe('Mesh · 1 of 1 confirmed');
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

test('only nodes offering this vault count toward backups, even with identical display names', async () => {
    const second = { ...node, key: 'server', secret: 'server-link' };
    online.add(second.key);
    directory = [owner, node, second, { ...node, key: 'unrelated', secret: 'unrelated-link' }];
    const other = { owner, node: second, grant: { ...backup.grant, node: second.key, head: 'previous' } };
    offers = [backup, other, backup];
    await show();
    expect(summary()).toBe('Mesh · Backups 1 of 2');
    expect(summaryButton()?.getAttribute('aria-label')).toContain('Mesh · Backups 1 of 2');
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(root.textContent).toContain('The vault owner’s backup differs from your version');
    offers = [backup, { ...other, grant: { ...other.grant, head } }];
    await show();
    expect(summary()).toBe('Mesh · Backups 2 of 2');
    expect(summaryButton()?.getAttribute('aria-label')).toContain('Mesh · Backups 2 of 2');
});

async function deviceRows(compact = true) {
    const { VaultDeviceRows, useVaultReport } = await import('../vault-status');
    function Rows() {
        return h(VaultDeviceRows, { model, file, report: useVaultReport(model, file), compact });
    }
    const refresh = () => act(() => render(h(Rows, {}), root));
    await refresh();
    await act(() => reportReady.promise);
    return {
        refresh,
        groups: () => Array.from(root.getElementsByTagName('section'), group => [
            group.getAttribute('aria-label'), group.getElementsByTagName('h3')[0].getElementsByTagName('span')[0].textContent
        ]),
        rows: () => Array.from(root.getElementsByTagName('details'), row => {
            const line = row.getElementsByTagName('summary')[0];
            const mark = Array.from(line.getElementsByTagName('span')).find(el => el.getAttribute('role') === 'img');
            expect(mark?.getAttribute('aria-label')).toBeTruthy();
            expect(line.getElementsByTagName('time')).toHaveLength(0);
            return [line.getElementsByTagName('strong')[0].textContent, row.getAttribute('data-presence'),
                row.getAttribute('data-receipt'), mark?.getAttribute('aria-label')];
        })
    };
}

test('full vault rows mark only the presence label, including devices without a receipt', async () => {
    directory = [owner, node, laptop];
    online.add(laptop.key);
    offers = [{ ...backup, editors: [laptop.key] }];
    await deviceRows(false);
    const labels = Array.from(root.getElementsByTagName('span'))
        .filter(span => span.getAttribute('class') === 'vault-device-presence');
    expect(labels.map(label => {
        const row = label.parentNode as Element;
        return [row.getElementsByTagName('strong')[0].textContent, row.getAttribute('data-presence'), label.textContent];
    })).toEqual([
        [node.name, 'online', 'Online'],
        [laptop.name, 'online', 'Online'],
        ['Original owner · iPhone', 'disconnected', 'Not connected']
    ]);
    expect(root.textContent).toContain('Backup confirmed for this version');
});

test('compact rows separate online state, shared editor confirmations and node receipts', async () => {
    directory = [owner, node, laptop];
    reports = [{ device: laptop, head, confirmed: 123 }];
    online.add(owner.key);
    ownerConfirmed = false;
    offers = [otherVersion];
    memberBackups.set(node.key, 'sending');
    const view = await deviceRows();
    expect(view.groups()).toEqual([['Sync', '1/2'], ['Backup', '0/1']]);
    expect(view.rows()).toEqual([
        [owner.name, 'online', 'waiting', 'Waiting for vault confirmation'],
        [laptop.name, 'disconnected', 'confirmed', 'Confirmed'],
        [node.name, 'online', 'syncing', 'Backing up your version…']
    ]);
    expect(root.getElementsByTagName('time')).toHaveLength(2);
    ownerConfirmed = true;
    memberBackups.set(node.key, 'failed');
    await view.refresh();
    expect(view.groups()).toEqual([['Sync', '2/2'], ['Backup', '0/1']]);
    expect(view.rows()[2]).toEqual([node.name, 'online', 'failed', 'Could not back up your version']);
    memberBackups.set(node.key, 'stored');
    await view.refresh();
    expect(view.groups()).toEqual([['Sync', '2/2'], ['Backup', '1/1']]);
    expect(view.rows()[2]).toEqual([node.name, 'online', 'confirmed', 'Your version is backed up']);
});

test('a node with a legacy conflict has one expandable row and no empty editor group', async () => {
    localVault = {
        peers: [{ key: node.key, secret: 'node-link', name: node.name, pending: bytes, pendingHead: head }],
        copyGrants: [{ key: node.key, id: await offerId(node, vault), sync: true }]
    };
    stored.add(node.key);
    const view = await deviceRows();
    expect(view.groups()).toEqual([['Backup', '1/1']]);
    expect(view.rows()).toEqual([[node.name, 'online', 'review', 'Review changes in the vault']]);
    expect(root.textContent).toContain('Backup confirmed for this version');
    expect(root.textContent).toContain('Review changes in the vault');
});

test('an independent Headless route shows the live editor directory with the original owner offline', async () => {
    const outsider = { ...laptop, key: 'outsider', name: 'Other Mesh', networkId: 'another' };
    directory = [owner, node, laptop, outsider];
    online.add(laptop.key);
    offers = [{ ...backup, editors: [laptop.key, outsider.key, node.key, owner.key] }];
    const view = await deviceRows();
    expect(view.groups()).toEqual([['Backup', '1/1']]);
    expect(view.rows()).toEqual([[node.name, 'online', 'confirmed', 'Backup confirmed for this version']]);
    const statusGroup = Array.from(root.getElementsByTagName('div'))
        .find(el => el.getAttribute('aria-label') === 'Device status');
    expect(statusGroup?.textContent).toContain('Original owner · iPhone');
    expect(statusGroup?.textContent).toContain(laptop.name);
    expect(statusGroup?.textContent).not.toContain(node.name);
    expect(statusGroup?.getElementsByTagName('h3')[0].textContent).toBe('Device status');
    expect(root.getElementsByTagName('section')[0].textContent).not.toContain('Original owner');
    expect(root.textContent).toContain(laptop.name + 'Online');
    expect(root.textContent).not.toContain('Waiting for vault confirmation');
    expect(root.textContent).not.toContain(outsider.name);
    expect(root.textContent).toContain('Original owner · iPhone');
    expect(root.textContent).not.toContain('Waiting for the other device');
    offers = [{ ...backup, editors: [] }];
    await view.refresh();
    expect(view.groups()).toEqual([['Backup', '1/1']]);
    expect(root.textContent).not.toContain(laptop.name);
    offers = [];
    await view.refresh();
    expect(root.textContent).not.toContain(node.name);
    expect(root.textContent).not.toContain('Backup confirmed for this version');
});

test('an active node previously reported by an offline owner has presence but no backup proof', async () => {
    offers = [];
    reports = [{ device: node }];
    online.add(owner.key);
    await show();
    expect(root.textContent).toContain(node.name + 'Online');
    online.delete(owner.key);
    reports = [];
    reportedNode.mockImplementation(() => true);
    await show();
    expect(root.textContent).toContain(node.name + 'Online');
    expect(root.textContent).toContain('Backup not confirmed');
    expect(summary()).toBe('Mesh · Backups 0 of 1');
    expect(root.textContent).not.toContain('Waiting for the other device');
    online.delete(node.key);
    await show();
    expect(root.textContent).not.toContain(node.name);
});

test('only the owner disconnects, leaving the same live Headless receipt and member connections', async () => {
    directory = [owner, node, laptop];
    online.add(owner.key);
    online.add(laptop.key);
    reports = [{ device: node }, { device: laptop, head, confirmed: 123 }];
    offers = [{ ...backup, editors: [laptop.key] }];
    await show();
    expect(summary()).toBe('Mesh · 2 of 2 confirmed');
    online.delete(owner.key);
    // Test the interval between the last heartbeat and catalog disposal too.
    for (const rows of [[{ device: node }, { device: laptop }], []]) {
        reports = rows;
        await show();
        expect(summary()).toBe('Mesh · Backups 1 of 1');
        expect(root.textContent).toContain('Original owner · iPhone');
        expect(root.textContent).toContain(laptop.name + 'Online');
        expect(root.textContent).toContain(node.name + 'Online');
        expect(root.textContent).toContain('Backup confirmed for this version');
        expect(root.textContent).not.toContain('Waiting for the other device');
    }
    online.delete(node.key);
    await show();
    expect(root.textContent).not.toContain('Backup confirmed for this version');
});

test('an offline owner with an unresolved conflict still requires review despite a stored backup', async () => {
    peer.pending = bytes;
    await show();
    expect(summary()).toBe('Mesh · Review changes');
    expect(status()).toBe('review');
    expect(root.textContent).toContain('Backup confirmed for this version');
});

test('a missed manual probe changes device presence alone, never a current authenticated member receipt', async () => {
    offers = [otherVersion];
    memberBackups.set(node.key, 'stored');
    await show();
    expect(summary()).toBe('Mesh · Backups 1 of 1');
    unanswered.add(node.key);
    await show();
    expect(root.textContent).toContain('No reply yet');
    expect(root.textContent).toContain('Your version is backed up');
    expect(summary()).toBe('Mesh · Backups 1 of 1');
    unanswered.clear();
    await show();
    expect(root.textContent).not.toContain('No reply yet');
    expect(summary()).toBe('Mesh · Backups 1 of 1');
});
