import { beforeEach, expect, mock, test } from 'bun:test';
import { h, render, type ContainerNode } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { SyncContribution } from '../src/extension-host/sync-contribution';

// Deliberately expose no method for reading a record's contents.
const getKey = mock((key: string[]) => {
    const request = {
        result: key[1] === 'work' ? key : undefined,
        error: Error('unavailable'), onsuccess() {}, onerror() {}
    };
    queueMicrotask(() => key[1] === 'broken' ? request.onerror() : request.onsuccess());
    return request;
});
const io = {
    initDb(done: () => void) { done(); },
    db: { transaction: () => ({ objectStore: () => ({ getKey }) }) }
};
mock.module('storage', () => ({ Storage: { cache: { io } } }));
const { bindSyncSelection, useReservedStorage } = await import('../src/extension-host/sync-history');
beforeEach(() => { getKey.mockClear(); });

function probe(useSelection: SyncContribution['useSelection']) {
    const root = { nodeType: 1, parentNode: null, firstChild: null, childNodes: [] } as unknown as ContainerNode;
    const model = {} as AppModel;
    const views: ReturnType<typeof useSelection>[] = [];
    function View({ id, locked }: { id?: string; locked: boolean }) {
        views.push(useSelection(model, id, locked));
        return null;
    }
    return {
        views,
        async show(id?: string, locked = false) {
            views.length = 0;
            await act(() => render(h(View, { id, locked }), root));
            // Let the IndexedDB request and its promise callbacks drain before the next render.
            await act(() => new Promise<void>(resolve => setImmediate(resolve)));
            return views.at(-1);
        },
        close: () => act(() => render(null, root))
    };
}

test('locking the same vault discards the unlocked answer and releases the provider', async () => {
    const read = mock(async () => false);
    const unsubscribe = mock(() => {});
    const subscribe = mock(() => unsubscribe);
    const view = probe(bindSyncSelection({ read, subscribe }));
    try {
        expect(await view.show('work')).toBe(false);
        expect(getKey).not.toHaveBeenCalled();
        expect(await view.show('work', true)).toBe(true);
        expect(view.views[0]).toBeUndefined();
        expect(getKey.mock.calls).toEqual([[['device-sync', 'work']]]);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledTimes(1);
        expect(subscribe).toHaveBeenCalledTimes(1);
        expect(await view.show('work')).toBe(false);
        expect(view.views[0]).toBeUndefined();
    } finally { await view.close(); }
    expect(unsubscribe).toHaveBeenCalledTimes(2);
});

test('late provider results cannot overwrite a newer refresh or a locked answer', async () => {
    const pending: ((value: boolean) => void)[] = [];
    let refresh!: () => void;
    const view = probe(bindSyncSelection({
        read: () => new Promise(resolve => pending.push(resolve)),
        subscribe(_model, notify) { refresh = notify; return () => {}; }
    }));
    try {
        expect(await view.show('work')).toBeUndefined();
        refresh();
        await act(async () => pending[1](true));
        await act(async () => pending[0](false));
        expect(view.views.at(-1)).toBe(true);
        refresh();
        expect(await view.show('work', true)).toBe(true);
        await act(async () => pending[2](false));
        expect(view.views.at(-1)).toBe(true);
    } finally { await view.close(); }
});

test('without a provider, existing history and unreadable storage still block a new file link', async () => {
    const globals = globalThis as typeof globalThis & { __KW_DEVICE_SYNC__?: boolean };
    globals.__KW_DEVICE_SYNC__ = false;
    const host = await import('../src/extension-host/vault-sync').finally(() => { delete globals.__KW_DEVICE_SYNC__; });
    expect(host.vaultSync).toBeUndefined();
    expect(host.useDeviceSelection).toBe(useReservedStorage);
    const view = probe(host.useDeviceSelection);
    const link = (id: string) => host.checkLocalFileChange({} as AppModel, { id } as FileModel, true, () => true);
    try {
        expect(await view.show()).toBe(false);
        expect(getKey).not.toHaveBeenCalled();
        expect(await view.show('work')).toBe(true);
        await expect(link('work')).rejects.toThrow('Mesh');
        expect(await view.show('fresh')).toBe(false);
        await link('fresh');
        expect(await view.show('broken')).toBe('error');
        await expect(link('broken')).rejects.toThrow('unavailable');
    } finally { await view.close(); }
});
