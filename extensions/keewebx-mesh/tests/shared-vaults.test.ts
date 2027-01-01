import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { StorageTarget } from '../revisions/destinations';
import type { Device } from '../store';
import type { VaultAccess } from '../vault-status';
import { container } from './mesh-dom';

const file = { id: 'work', name: 'Work.kdbx' } as FileModel;
const model = { files: [file] } as unknown as AppModel;
const backup: Device = { key: 'old', name: 'Mac mini', secret: 'first', kind: 'headless' };
const membership = { networkId: 'mesh', ownerKey: 'owner', roster: true } as const;
const phone: Device = { key: 'phone', name: 'Phone', secret: 'second', ...membership };
const node: Device = { key: 'node', name: 'Archive', secret: 'third', kind: 'headless', ...membership };
const groupLabel = 'Share Work with all members';
const backupLabel = 'Back up Work to Mac mini';
const nodeLabel = 'Back up Work only';
const historyNote = 'Includes version history, which may contain old passwords and deleted items.';
const allowCopies = mock(async (_file: FileModel, _devices: Device[], _enabled: boolean, _revoke?: Device[], _historyMembers?: Device[]) => {});
mock.module('../runtime', () => ({ runtime: () => ({ allowCopies }) }));
mock.module('../host', () => ({ canAccessDevices: () => true, clean: () => true, eligible: () => true,
    ownsVault: (_model: AppModel, file: FileModel) => file.id !== 'received' }));
mock.module('../discovery', () => ({ matchOpenVaults: mock() }));
mock.module('../enrollment', () => ({ prepareImport: mock() }));
mock.module('app/vault-sync-host', () => ({ vaultRoot: (file: FileModel) => file.id }));
mock.module('app/vault-location', () => ({ vaultDisplayName: (_model: AppModel, file: FileModel) => file.name.replace(/\.kdbx$/, '') }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: mock() }));
mock.module('ui-kit/components', () => ({ IconTile: () => null }));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
mock.module('../member-presence', () => ({ deviceName: (device: Device) => device.name }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text)
}));
const { DeviceVaults, ReviewSharing, sharingReviews, VaultSharing } = await import('../shared-vaults');

let root: Element;
beforeEach(() => {
    root = container();
    allowCopies.mockClear();
});
afterEach(() => act(() => render(null, root)));

function show(selected: Device[], list = [backup, phone, node],
    { offline = false, expanded = true, historyNetworkId = '', targets = new Map<string, StorageTarget>() } = {}) {
    const shared = new Set(selected.map(device => device.key));
    return act(() => render(h(VaultSharing, {
        model, file, list, offline, expanded, listings: [],
        sharing: { names: [], shared, historyNetworkId, linked: new Set(), backups: new Map(), targets }
    }), root));
}
function checkbox(label: string) {
    const input = Array.from(root.getElementsByTagName('input')).find(el => el.getAttribute('aria-label') === label);
    if (!input) throw Error('Missing control ' + label);
    return input;
}
function toggle(label: string) {
    const input = checkbox(label);
    expect(input.hasAttribute('disabled')).toBe(false);
    return act(async () => {
        input.checked = !input.checked;
        input.dispatchEvent(new Event('change'));
        await Promise.resolve();
    });
}

function mode() {
    const [control] = Array.from(root.getElementsByTagName('select'));
    expect(control.getAttribute('aria-label')).toBe('Sharing for Work');
    return control;
}
function select(value: string) {
    const control = mode();
    return act(async () => {
        control.value = value;
        control.dispatchEvent(new Event('change'));
        await Promise.resolve();
    });
}
function currentMode() {
    const control = mode();
    return control.value ?? control.getAttribute('value');
}

function description(control: HTMLSelectElement | HTMLInputElement) {
    const ids = control.getAttribute('aria-describedby');
    expect(ids).toBeTruthy();
    return ids!.split(' ').map(id => {
        const hints = Array.from(root.getElementsByTagName('small')).filter(hint => hint.getAttribute('id') === id);
        expect(hints).toHaveLength(1);
        return hints[0].textContent;
    }).join(' ');
}

const tablet: Device = { ...membership, key: 'tablet', secret: 'pair', admission: 'one', name: 'Tablet' };
const travel = { id: 'travel', name: 'Travel.kdbx' } as FileModel;
const home = { id: 'home', name: 'Home.kdbx' } as FileModel;
function grants(...devices: Device[]): VaultAccess {
    return { names: [], shared: new Set(devices.map(d => d.key)), linked: new Set(), backups: new Map(), targets: new Map() };
}

test('device details show only current local grants and leave sharing changes to the vault manager', async () => {
    const received = { id: 'received', name: 'Confidential' } as FileModel;
    const manage = mock(() => {});
    const access = new Map([[file, grants(phone)], [travel, grants(node)], [received, grants(phone)]]);
    access.get(file)!.linked.add(phone.key);
    access.get(travel)!.backups.set(node.key, node.name);
    const show = (device: Device, files = [file, travel, home, received]) =>
        act(() => render(h(DeviceVaults, { model, files, device, access, manage }), root));
    await show(phone);
    expect(root.textContent).toContain('Work · Sync');
    expect(root.textContent).not.toMatch(/Travel|Confidential/);
    expect(root.textContent).toContain('Some permissions are unavailable.');
    await act(() => root.getElementsByTagName('button')[0].click());
    expect(manage).toHaveBeenCalledTimes(1);
    expect(allowCopies).not.toHaveBeenCalled();
    await show(node);
    expect(root.textContent).toContain('Travel · Backup');
    expect(root.textContent).not.toContain('Work');
    await show(phone, [received]);
    expect(root.textContent).not.toContain('Confidential');
    expect(root.getElementsByTagName('button')).toHaveLength(0);
});

test('sharing review requires a browser member grant and skips private, backup-only and already shared vaults', () => {
    const linked = { key: 'linked', name: 'Laptop', secret: 'local' };
    const devices = [phone, node, backup, tablet, linked];
    const access = new Map([[file, grants(phone, node)], [travel, grants(node, backup)], [home, grants()]]);
    const reviews = () => [...sharingReviews(model, [file, travel, home], devices, [], access)];
    expect(reviews()).toEqual([[tablet, [file]]]);
    access.set(file, grants(phone, tablet));
    access.set(home, grants(linked));
    expect(reviews()).toEqual([]);
    access.set(travel, grants(phone));
    access.get(travel)!.targets!.set(tablet.key, { key: tablet.key } as StorageTarget);
    expect(reviews()).toEqual([]);
    expect(allowCopies).not.toHaveBeenCalled();
});

function review(device = tablet, offline = false) {
    const files = [file, travel, home];
    const access = new Map(files.map(vault => [vault, grants(phone)]));
    access.get(travel)!.historyNetworkId = membership.networkId;
    return act(() => render(h(ReviewSharing, { model, device, files, access, offline }), root));
}
function chooseVault(index: number) {
    const input = root.getElementsByTagName('input')[index];
    return act(() => {
        input.checked = true;
        input.dispatchEvent(new Event('change'));
    });
}

test('review grants exactly the checked vaults to one device only after confirmation', async () => {
    await review();
    const button = root.getElementsByTagName('button')[0];
    expect(button.textContent).toBe('Share selected with Tablet');
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(Array.from(root.getElementsByTagName('input'), input => input.checked)).toEqual([false, false, false]);
    const label = root.getElementsByTagName('label')[1];
    expect(label.textContent).toContain('Travel');
    expect(label.getElementsByTagName('small')[0].textContent).toBe('Includes version history');
    await chooseVault(0);
    await chooseVault(1);
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(allowCopies).not.toHaveBeenCalled();
    await act(async () => { button.click(); await Promise.resolve(); });
    expect(allowCopies.mock.calls).toEqual([[file, [tablet], true], [travel, [tablet], true]]);
    expect(button.hasAttribute('disabled')).toBe(true);
});

test('offline review blocks sharing and a replacement link cannot inherit the selection', async () => {
    await review();
    await chooseVault(0);
    await review(tablet, true);
    const button = root.getElementsByTagName('button')[0];
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(root.getElementsByTagName('input')[0].hasAttribute('disabled')).toBe(true);
    await act(() => button.click());
    await review({ ...tablet, admission: 'two' });
    expect(root.getElementsByTagName('input')[0].checked).toBe(false);
    expect(button.hasAttribute('disabled')).toBe(true);
    await act(() => button.click());
    expect(allowCopies).not.toHaveBeenCalled();
});

test('each mode explains its scope even before opening vault details', async () => {
    await show([], undefined, { expanded: false });
    expect(Array.from(mode().getElementsByTagName('option'), option => option.textContent))
        .toEqual(['Private', 'Backup only', 'Share with all members']);
    expect(description(mode())).toContain('trusted devices');
    expect(description(mode())).toContain('private backup to Archive');
    await show([node, backup], undefined, { expanded: false });
    expect(description(mode())).toBe('Encrypted backup from this device to Archive only. Other members can’t download it. ' +
        'Share with all members · ' + historyNote);
    expect(description(checkbox(backupLabel))).toBe('Encrypted backup only. Other members can’t download it.');
    await show([node, phone, backup], undefined, { expanded: false });
    expect(description(mode())).toContain('Two-way sync lets every member edit this vault.');
    expect(description(mode())).toContain('Share only with devices you trust.');
    expect(description(mode())).toContain('latest Headless backup from Archive even when this device is offline');
    expect(description(mode())).not.toContain(backup.name);
    expect(allowCopies).not.toHaveBeenCalled();
});

test('a retained backup never contributes to a Mesh mode or a group write', async () => {
    await show([backup]);
    expect(checkbox(backupLabel).checked).toBe(true);
    expect(currentMode()).toBe('none');
    expect(root.textContent).not.toContain('Partially shared');
    await select('all');
    await show([backup, phone, node]);
    expect(currentMode()).toBe('all');
    await select('none');
    expect(allowCopies.mock.calls).toEqual([[file, [phone, node], true, [], [phone, node]], [file, [], true, [phone, node]]]);
});

test('local backups remain independent of full Mesh sharing', async () => {
    await show([phone, node]);
    expect(currentMode()).toBe('all');
    expect(checkbox(backupLabel).checked).toBe(false);
    await toggle(backupLabel);
    await show([phone, node, backup]);
    expect(currentMode()).toBe('all');
    await toggle(backupLabel);
    expect(allowCopies.mock.calls).toEqual([[file, [backup], true], [file, [backup], false]]);
});

test('partial sharing is explicit and switching to backup only commits both changes at once', async () => {
    const second: Device = { ...node, key: 'second', secret: 'fourth', name: 'Studio' };
    const list = [phone, node, second, backup];
    await show([phone, node, backup], list);
    expect(currentMode()).toBe('partial');
    expect(mode().getElementsByTagName('option')[0].hasAttribute('disabled')).toBe(true);
    expect(root.textContent).toContain('Partially shared');
    expect(description(mode())).toBe('Current access · Phone, Archive');
    await select('partial');
    await select('invalid');
    expect(allowCopies).not.toHaveBeenCalled();
    await select('backup');
    expect(allowCopies).toHaveBeenCalledTimes(1);
    expect(allowCopies).toHaveBeenCalledWith(file, [second], true, [phone]);
    await show([node, second, backup], list);
    expect(currentMode()).toBe('backup');
    expect(root.textContent).not.toContain('Partially shared');
    expect(description(mode())).toContain('Archive, Studio only');
    await select('all');
    expect(allowCopies).toHaveBeenLastCalledWith(file, [phone], true, [], [phone, node, second]);
    await show([node], list);
    expect(currentMode()).toBe('partial');
    expect(description(mode())).toBe('Current access · Archive Share with all members · ' + historyNote);
    await select('none');
    expect(allowCopies).toHaveBeenLastCalledWith(file, [], true, [node]);
});

test('offline mode permits only changes that withdraw existing grants', async () => {
    await show([backup, node, phone], undefined, { offline: true });
    await select('backup');
    expect(allowCopies).toHaveBeenCalledWith(file, [], true, [phone]);
    await show([phone], undefined, { offline: true });
    const options = mode().getElementsByTagName('option');
    expect(Array.from(options, item => item.hasAttribute('disabled'))).toEqual([true, false, true, true]);
    await select('backup');
    await select('all');
    expect(allowCopies).toHaveBeenCalledTimes(1);
    await select('none');
    expect(allowCopies).toHaveBeenLastCalledWith(file, [], true, [phone]);
});

test('a lone local backup can be stopped offline and never implies a Mesh sharing option', async () => {
    await show([backup], [backup], { offline: true });
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    expect(root.textContent).toContain('Back up to Mac mini');
    expect(root.textContent).not.toContain('Share with all members');
    await toggle(backupLabel);
    expect(allowCopies.mock.calls).toEqual([[file, [backup], false]]);
    await show([], [backup], { offline: true });
    expect(checkbox(backupLabel).hasAttribute('disabled')).toBe(true);
});

test('Headless-only and browser-only groups use a single, accurately named checkbox', async () => {
    await show([], [node]);
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    expect(root.textContent).not.toContain('Share with all members');
    expect(root.textContent).toContain('Backup only');
    expect(description(checkbox(nodeLabel))).toContain('to Archive only');
    expect(description(checkbox(nodeLabel))).toContain('Other members can’t download it');
    await toggle(nodeLabel);
    expect(allowCopies).toHaveBeenCalledWith(file, [node], true);
    const destination = { key: node.key } as StorageTarget;
    await show([], [phone, node], { targets: new Map([[node.key, destination]]) });
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    expect(root.getElementsByTagName('select')).toHaveLength(0);
    expect(root.textContent).not.toContain('Backup only');
    expect(description(checkbox(groupLabel))).toContain('Two-way sync lets every member edit');
    expect(description(checkbox(groupLabel))).not.toContain('Archive');
    await toggle(groupLabel);
    expect(allowCopies).toHaveBeenLastCalledWith(file, [phone], true);
});

test('a rejected scope change never replaces the saved mode', async () => {
    await show([node, backup], undefined, { expanded: false });
    allowCopies.mockRejectedValueOnce(Error('stale device'));
    await select('all');
    expect(root.textContent).toContain('Could not update sync data');
    expect(currentMode()).toBe('backup');
    expect(description(mode())).toContain('Other members can’t download it.');
    expect(checkbox(backupLabel).checked).toBe(true);
    await select('none');
    expect(allowCopies.mock.calls).toEqual([[file, [phone], true, [], [phone, node]], [file, [], true, [node]]]);
});

test('linked help starts collapsed, but current partial access is always visible', async () => {
    const laptop = { key: 'one', name: 'Laptop', secret: 'one' };
    const tablet = { key: 'two', name: 'Tablet', secret: 'two' };
    const list = [laptop, tablet];
    await show([], list);
    const hint = root.getElementsByTagName('small')[0];
    expect(hint.hasAttribute('hidden')).toBe(true);
    expect(root.getElementsByTagName('button')[0].getAttribute('aria-controls')).toBe(hint.getAttribute('id'));
    expect(checkbox('Share Work with linked devices').getAttribute('aria-describedby')).toBe(hint.getAttribute('id'));
    await show([tablet], list);
    expect(description(checkbox('Share Work with linked devices'))).toBe('Current access · Tablet');
    expect(Array.from(root.getElementsByTagName('small')).every(el => !el.hasAttribute('hidden'))).toBe(true);
    expect(allowCopies).not.toHaveBeenCalled();
});

test('linked browsers and individual backup choices stay separate from roster members', async () => {
    const linked: Device = { key: 'laptop', name: 'Laptop', secret: 'fourth' };
    const other: Device = { key: 'other', name: 'Studio', secret: 'fifth', kind: 'headless' };
    const linkedLabel = 'Share Work with linked devices';
    await show([linked, backup], [linked, backup, other, phone]);
    expect(checkbox(linkedLabel).checked).toBe(true);
    expect(description(checkbox(linkedLabel))).toContain('linked devices edit this vault');
    expect(description(checkbox(backupLabel))).toContain('Encrypted backup only');
    expect(description(checkbox('Back up Work to Studio'))).toContain('Encrypted backup only');
    expect(checkbox(groupLabel).indeterminate).toBe(false);
    await toggle(linkedLabel);
    await toggle(groupLabel);
    await toggle('Back up Work to Studio');
    expect(allowCopies.mock.calls).toEqual([[file, [linked], false], [file, [phone], true, [], [phone]], [file, [other], true]]);

    await show([], [linked, backup]);
    expect(root.textContent).not.toContain('Share with all members');
    await toggle(linkedLabel);
    expect(allowCopies).toHaveBeenLastCalledWith(file, [linked], true);
});

test('a new full share discloses history before enabling it, without a second control', async () => {
    await show([], [phone]);
    expect(root.textContent).toContain(historyNote);
    expect(description(checkbox(groupLabel))).toContain(historyNote);
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    await toggle(groupLabel);
    expect(allowCopies.mock.calls).toEqual([[file, [phone], true, [], [phone]]]);
    await show([phone], [phone], { historyNetworkId: 'mesh' });
    expect(root.textContent).toContain(historyNote);
    expect(description(checkbox(groupLabel))).toContain(historyNote);
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    await toggle(groupLabel);
    expect(allowCopies).toHaveBeenLastCalledWith(file, [phone], false);

    await show([], [phone, node]);
    expect(root.textContent).toContain('Share with all members · ' + historyNote);
    expect(description(mode())).toContain(historyNote);
    expect(root.getElementsByTagName('input')).toHaveLength(0);
    await select('backup');
    expect(allowCopies).toHaveBeenLastCalledWith(file, [node], true, []);
    await show([node], [phone, node]);
    expect(root.textContent).toContain('Share with all members · ' + historyNote);
    await select('all');
    expect(allowCopies).toHaveBeenLastCalledWith(file, [phone], true, [], [phone, node]);
});

test('older live-only shares keep their choice and backups alone never offer history', async () => {
    await show([], [node, backup]);
    expect(root.textContent).not.toContain(historyNote);
    await show([phone, node], [phone, node]);
    expect(root.textContent).not.toContain(historyNote);
    expect(root.getElementsByTagName('input')).toHaveLength(0);
    await show([phone, node], [phone, node], { historyNetworkId: 'other' });
    expect(root.textContent).not.toContain(historyNote);
    await show([phone], [phone, node]);
    expect(root.textContent).not.toContain(historyNote);
    await select('all');
    expect(allowCopies.mock.calls).toEqual([[file, [node], true, []]]);
});
