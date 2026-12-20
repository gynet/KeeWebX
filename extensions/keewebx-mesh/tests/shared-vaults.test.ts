import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { StorageTarget } from '../revisions/destinations';
import type { Device } from '../store';
import { container } from './mesh-dom';

const file = { id: 'work', name: 'Work.kdbx' } as FileModel;
const model = { files: [file] } as unknown as AppModel;
const backup: Device = { key: 'old', name: 'Mac mini', secret: 'first', kind: 'headless' };
const membership = { networkId: 'mesh', ownerKey: 'owner', roster: true } as const;
const phone: Device = { key: 'phone', name: 'Phone', secret: 'second', ...membership };
const node: Device = { key: 'node', name: 'Archive', secret: 'third', kind: 'headless', ...membership };
const groupLabel = 'Share Work with all members';
const backupLabel = 'Back up Work to Mac mini';
const nodeLabel = 'Back up Work to Archive';
const allowCopies = mock(async (_file: FileModel, _devices: Device[], _enabled: boolean) => {});
mock.module('../runtime', () => ({ runtime: () => ({ allowCopies }) }));
mock.module('../host', () => ({ clean: () => true, eligible: () => true, ownsVault: () => true }));
mock.module('../discovery', () => ({ matchOpenVaults: mock() }));
mock.module('../enrollment', () => ({ prepareImport: mock() }));
mock.module('app/vault-sync-host', () => ({ vaultRoot: (file: FileModel) => file.id }));
mock.module('app/vault-location', () => ({ vaultDisplayName: () => 'Work' }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: mock() }));
mock.module('ui-kit/components', () => ({ IconTile: () => null }));
mock.module('../vault-status', () => ({ deviceName: (device: Device) => device.name }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text)
}));
const { VaultSharing } = await import('../shared-vaults');

let root: Element;
beforeEach(() => {
    root = container();
    allowCopies.mockClear();
});
afterEach(() => act(() => render(null, root)));

function show(selected: Device[], list = [backup, phone, node],
    { offline = false, expanded = true, targets = new Map<string, StorageTarget>() } = {}) {
    const shared = new Set(selected.map(device => device.key));
    return act(() => render(h(VaultSharing, {
        model, file, list, offline, expanded, listings: [],
        sharing: { names: [], shared, linked: new Set(), backups: new Map(), targets }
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

test('a retained backup never contributes to the Mesh checkbox or a group write', async () => {
    await show([backup]);
    expect(checkbox(backupLabel).checked).toBe(true);
    expect(checkbox(groupLabel).checked).toBe(false);
    expect(checkbox(groupLabel).indeterminate).toBe(false);
    expect(root.textContent).not.toContain('Partially shared');
    await toggle(groupLabel);
    await show([backup, phone, node]);
    expect(checkbox(groupLabel).checked).toBe(true);
    await toggle(groupLabel);
    expect(allowCopies.mock.calls).toEqual([[file, [phone, node], true], [file, [phone, node], false]]);
});

test('backup can be enabled and stopped without changing a fully shared Mesh', async () => {
    await show([phone, node]);
    expect(checkbox(groupLabel).checked).toBe(true);
    expect(checkbox(groupLabel).indeterminate).toBe(false);
    expect(checkbox(backupLabel).checked).toBe(false);
    await toggle(backupLabel);
    await show([phone, node, backup]);
    await toggle(backupLabel);
    expect(allowCopies.mock.calls).toEqual([[file, [backup], true], [file, [backup], false]]);
});

test('partial sharing only adds missing members and its stop action preserves a local backup', async () => {
    await show([phone, backup]);
    expect(checkbox(groupLabel).indeterminate).toBe(true);
    expect(checkbox(backupLabel).indeterminate).toBe(false);
    await toggle(groupLabel);
    const stop = root.getElementsByTagName('button')[0];
    expect(stop.textContent).toBe('Stop sharing');
    await act(() => stop.click());
    expect(allowCopies.mock.calls).toEqual([[file, [node], true], [file, [phone], false]]);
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

test('vault details can back up to one Headless member without sharing with any other device', async () => {
    const second: Device = { ...node, key: 'second', secret: 'fourth', name: 'Studio' };
    const list = [phone, node, second, backup];
    await show([], list, { expanded: false });
    expect(root.getElementsByTagName('input')).toHaveLength(2);
    expect(root.textContent).not.toContain('Back up to Archive');
    expect(checkbox(backupLabel).checked).toBe(false);
    await show([], list);
    expect(root.textContent).toContain('Back up to Archive');
    await toggle(nodeLabel);
    await show([node], list);
    expect(checkbox(groupLabel).indeterminate).toBe(true);
    expect(checkbox(nodeLabel).checked).toBe(true);
    expect(checkbox('Back up Work to Studio').checked).toBe(false);
    expect(checkbox(backupLabel).checked).toBe(false);
    await toggle(nodeLabel);
    expect(allowCopies.mock.calls).toEqual([[file, [node], true], [file, [node], false]]);
});

test('a single Mesh member needs only one control and storage destinations keep their own controls', async () => {
    await show([], [node]);
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    await toggle(groupLabel);
    expect(allowCopies).toHaveBeenCalledWith(file, [node], true);
    const destination = { key: node.key } as StorageTarget;
    await show([], [phone, node], { targets: new Map([[node.key, destination]]) });
    expect(root.getElementsByTagName('input')).toHaveLength(1);
    expect(root.textContent).not.toContain('Back up to Archive');
    await toggle(groupLabel);
    expect(allowCopies).toHaveBeenLastCalledWith(file, [phone], true);
});

test('a rejected backup change leaves both controls at their last saved state', async () => {
    await show([backup]);
    allowCopies.mockRejectedValueOnce(Error('stale pairing'));
    await toggle(backupLabel);
    expect(root.textContent).toContain('Could not update sync data');
    expect(checkbox(backupLabel).checked).toBe(true);
    expect(checkbox(groupLabel).checked).toBe(false);
    await toggle(groupLabel);
    expect(root.textContent).not.toContain('Could not update sync data');
    expect(allowCopies.mock.calls).toEqual([[file, [backup], false], [file, [phone, node], true]]);
});

test('linked browsers and individual backup choices stay separate from roster members', async () => {
    const linked: Device = { key: 'laptop', name: 'Laptop', secret: 'fourth' };
    const other: Device = { key: 'other', name: 'Studio', secret: 'fifth', kind: 'headless' };
    const linkedLabel = 'Share Work with linked devices';
    await show([linked, backup], [linked, backup, other, phone]);
    expect(checkbox(linkedLabel).checked).toBe(true);
    expect(checkbox(groupLabel).indeterminate).toBe(false);
    await toggle(linkedLabel);
    await toggle(groupLabel);
    await toggle('Back up Work to Studio');
    expect(allowCopies.mock.calls).toEqual([[file, [linked], false], [file, [phone], true], [file, [other], true]]);

    await show([], [linked, backup]);
    expect(root.textContent).not.toContain('Share with all members');
    await toggle(linkedLabel);
    expect(allowCopies).toHaveBeenLastCalledWith(file, [linked], true);
});
