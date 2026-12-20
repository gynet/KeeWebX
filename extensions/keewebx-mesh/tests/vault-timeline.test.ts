import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { VaultRevision } from '@keewebx/sync/revision';
import type { HistoryVersion, VaultVersionChange } from 'app/version-history';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Activity } from '../revisions/activity';
import { container } from './mesh-dom';

const defaults = {
    model: {} as AppModel,
    file: { id: 'file' } as FileModel,
    vaultId: 'database',
    self: 'device-key',
    devices: [{ name: 'Phone', key: 'phone-key', secret: 'never-render-this' }]
};
function revision(id: string, timestamp: number, parents: string[] = []): VaultRevision {
    return {
        version: 1, revisionId: id, contentHash: 'content-' + id, parents,
        deviceId: 'phone-key', timestamp, vaultId: defaults.vaultId, signature: 'signed'
    };
}
function item(id: string, origin?: VaultRevision): Activity {
    return { head: 'content-' + id, prior: 'prior-' + id, size: 1, origin, kind: 'receive', recorded: 500 };
}

const local = item('own', { ...revision('own', 10), deviceId: defaults.self });
const remote = item('synced', revision('synced', 30));
const read = mock(async (_db: IDBDatabase, head: string) => ({ head, bytes: new ArrayBuffer(1) }));
const snapshot = mock(async (_vault: string, id: string) => ({ revision: revision(id, 100), bytes: new ArrayBuffer(1) }));
const compare = mock(async (): Promise<VaultVersionChange[]> => []);
mock.module('app/vault-sync-host', () => ({ compareVaultVersions: compare }));
mock.module('app/i18n', () => ({ t: (text: string) => text, currentLocale: () => 'en-US' }));
mock.module('../store', () => ({ cacheDb: async () => ({}) }));
mock.module('../host', () => ({
    recoveryGuard: (_model: AppModel, _file: FileModel, check: () => void) => check, vaultAccess: mock()
}));
mock.module('../revisions/activity', () => ({ activityStore: () => ({ read }) }));
mock.module('../revisions/snapshots', () => ({ browserSnapshots: () => ({ read: snapshot }) }));
const { VaultTimeline } = await import('../vault-timeline');
const { VersionHeading, VersionTimeline } = await import('app/version-history');

let root: Element;
beforeEach(() => {
    root = container();
    read.mockClear();
    snapshot.mockClear();
    compare.mockClear();
});
afterEach(() => act(() => render(null, root)));

function show(activity: Activity[], revisions?: VaultRevision[], canCompare = true) {
    return act(() => render(h(VaultTimeline, { ...defaults, activity, revisions, canCompare }), root));
}
function buttons() {
    return Array.from(root.getElementsByTagName('button'));
}
async function click(button: HTMLButtonElement) {
    await act(() => button.click());
    await act(() => new Promise<void>(resolve => setImmediate(resolve)));
}

test('commit order survives clock skew and unknown authors are never inferred from a sender', async () => {
    await show([local, remote, item('unattributed')]);
    expect(Array.from(root.getElementsByTagName('bdi'), el => el.textContent))
        .toEqual(['This device', 'Phone', 'Unknown device']);
    expect(Array.from(root.getElementsByTagName('time'), el => Date.parse(el.getAttribute('dateTime')!)))
        .toEqual([10, 30, 500]);
    expect(root.textContent).toContain('Recorded');
    expect(root.toString()).not.toContain('phone-key');
    expect(root.toString()).not.toContain('never-render-this');
    expect(read).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
});

test('the same save appears once and another branch compares against its own explicit parent', async () => {
    await show([remote], [revision('synced', 32), revision('other', 60), revision('child', 80, ['older']),
        revision('older', 10), revision('partial', 75, ['missing'])]);
    expect(root.getElementsByTagName('time').length).toBe(5);
    expect(buttons()).toHaveLength(2);
    await click(buttons()[1]);
    expect(snapshot.mock.calls).toEqual([['database', 'older'], ['database', 'child']]);
    expect(read).not.toHaveBeenCalled();
    expect(root.textContent).toContain('No visible changes');
});

test('opening another version discards a late result, and unavailable copies show an error', async () => {
    const late = Promise.withResolvers<VaultVersionChange[]>();
    compare.mockReturnValueOnce(late.promise);
    await show([local, remote]);
    await click(buttons()[0]);
    expect(root.textContent).toContain('Loading');
    read.mockRejectedValueOnce(Error('internal details'));
    await click(buttons()[1]);
    await act(async () => {
        late.resolve([{ object: 'entry', title: 'Stale title', kind: 'renamed', fields: ['title'] }]);
        await late.promise;
    });
    expect(root.textContent).toContain('Cannot compare');
    expect(root.textContent).not.toContain('internal details');
    expect(root.textContent).not.toContain('Stale title');
    await show([local, remote], undefined, false);
    expect(buttons().every(button => button.hasAttribute('disabled'))).toBe(true);
    expect(root.textContent).not.toContain('Cannot compare');
});

test('versions and changed objects expand in bounded pages, revealing only titles and field categories', async () => {
    const activity = Array.from({ length: 35 }, (_, i) => item(String(i)));
    const changes = Array.from({ length: 40 }, (_, i): VaultVersionChange => ({
        title: 'Site ' + i, object: 'entry', kind: 'edited', fields: ['username', 'password']
    }));
    compare.mockResolvedValueOnce(changes);
    await show(activity);
    const count = root.getElementsByTagName('time').length;
    expect(count).toBeLessThan(activity.length);
    await click(buttons().find(button => button.textContent === 'Show more versions')!);
    expect(root.getElementsByTagName('time').length).toBeGreaterThan(count);
    await click(buttons()[0]);
    expect(read.mock.calls.map(([, head]) => head)).toEqual(['prior-0', 'content-0']);
    expect(root.textContent).toContain('Site 0');
    expect(root.textContent).toContain('Username · Password');
    const entries = () => root.getElementsByTagName('ul')[0].getElementsByTagName('li').length;
    const initial = entries();
    expect(initial).toBeLessThan(changes.length);
    await click(buttons().find(button => button.textContent === 'Show more changes')!);
    expect(entries()).toBeGreaterThan(initial);
    await click(buttons()[0]);
    expect(root.textContent).not.toContain('Site 0');
    expect(compare).toHaveBeenCalledTimes(1);
});

test('the history heading can stand alone with a selector and the same version actions', async () => {
    const version = {
        id: 'internal-id', title: 'Revision 2', caption: 'Current', timestamp: 80,
        actions: h('button', {}, 'Restore')
    };
    await act(() => render(h(VersionHeading, { version }, h('select', {})), root));
    expect(root.textContent).toContain('Revision 2');
    expect(root.textContent).toContain('Current');
    expect(root.getElementsByTagName('time').length).toBe(1);
    expect(root.getElementsByTagName('select').length).toBe(1);
    expect(buttons()[0].textContent).toBe('Restore');
    expect(root.toString()).not.toContain('internal-id');
});

test('revoking a row comparison cancels its read without blocking independent version actions', async () => {
    const result = Promise.withResolvers<VaultVersionChange[]>();
    const reader = mock((_signal: AbortSignal) => result.promise);
    const version: HistoryVersion = {
        id: 'pair', title: 'Backup', timestamp: 40, actions: h('button', {}, 'Recover'), compare: reader
    };
    function update(row: HistoryVersion) {
        return act(() => render(h(VersionTimeline, { versions: [row] }), root));
    }
    await update(version);
    await click(buttons()[1]);
    const [[signal]] = reader.mock.calls;
    await update({ ...version, title: 'Updated', compare: async () => [] });
    expect(signal.aborted).toBe(false);
    expect(root.textContent).toContain('Updated');
    await update({ ...version, compare: undefined });
    expect(signal.aborted).toBe(true);
    expect(buttons().map(button => button.textContent)).toEqual(['Recover']);
    await act(async () => {
        result.resolve([{ object: 'vault', kind: 'edited', title: 'Old copy', fields: ['notes'] }]);
        await result.promise;
    });
    await update(version);
    expect(root.textContent).not.toContain('Old copy');
    expect(reader).toHaveBeenCalledTimes(1);
});
