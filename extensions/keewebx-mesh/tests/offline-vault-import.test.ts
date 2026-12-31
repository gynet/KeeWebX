import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Fragment, h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import type { Offer } from '@keewebx/sync/catalog';
import type { OfflineOffer } from '../offline-vaults';
import type { CatalogSession } from '../peer-catalogs';
import type { Device } from '../store';
import { container } from './mesh-dom';

const common = { networkId: 'mesh', ownerKey: 'admin', roster: true } as const;
const owner: Device = { ...common, key: 'owner', secret: 'owner-link', name: 'Office Mac' };
const node: Device = { ...common, key: 'node', secret: 'node-link', name: 'NAS', kind: 'headless' };
const grant = { owner: owner.key, node: node.key, networkId: 'mesh', recipient: 'me', name: 'Work',
    sourceId: 'node-offer', id: 'owner-offer', head: 'version', signature: 'signature', roster: 'current' };
const backup: OfflineOffer = { owner, node, grant };
const source = { id: grant.id, owner: 'owner-tag' };
const bytes = new ArrayBuffer(64);
const infos: Array<{ id: string; shareSource: typeof source }> = [];
const files: FileModel[] = [];
const model = { files, fileInfos: Object.assign(infos, {
    get: (id: string) => infos.find(info => info.id === id)
}) } as unknown as AppModel;
const matches = new Map<string, FileModel | null>();
const observers = new Map<string, { changed(view?: CatalogSession): void }>();
const invalidation = new Set<() => void>();
const access = {
    state: 'open', epoch: 0,
    isCurrent: (epoch: number) => epoch === access.epoch,
    subscribeInvalidation: (callback: () => void) => {
        invalidation.add(callback);
        return () => invalidation.delete(callback);
    }
};
let authorized = true;
let offers: OfflineOffer[];
const prepare = mock(async (_device: Device, _id: string) => source);
const download = mock(async (_offer: OfflineOffer, _signal: AbortSignal) => bytes);
const request = mock(async (_offer: Offer) => {});
const receive = mock((_copy: ReceivedVault) => {});
const sync = {
    config: { enabled: true }, catalogVersion: () => 1,
    offlineVaults: { offers: () => offers, download },
    peerSessions: {
        observe(device: Device, observer: { changed(view?: CatalogSession): void }) {
            observers.set(device.key, observer);
            return () => observers.delete(device.key);
        }
    }
};
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('../host', () => ({ canAccessDevices: () => authorized, clean: () => true, eligible: () => true, ownsVault: () => true }));
mock.module('../discovery', () => ({
    matchOpenVaults: async (_model: AppModel, device: Device) => ({ matches: device.key === owner.key ? matches : new Map() })
}));
mock.module('../enrollment', () => ({ prepareImport: prepare }));
mock.module('app/vault-sync-host', () => ({ vaultRoot: (file: FileModel) => file.id }));
mock.module('app/vault-location', () => ({ vaultDisplayName: () => 'Work' }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => access }));
mock.module('ui-kit/components', () => ({ IconTile: () => null }));
mock.module('../member-presence', () => ({ deviceName: (device: Device) => device.name }));
mock.module('app/i18n', () => ({
    t: (text: string, ...args: string[]) => args.reduce((value, part) => value.replace('{}', part), text)
}));
const { DeviceCatalog, useListings, VaultOffers } = await import('../shared-vaults');

function Panel({ devices, member, offline }: { devices: Device[]; member?: boolean; offline?: boolean }) {
    const { listings, publish } = useListings(devices);
    return h(Fragment, null,
        ...devices.map(device => h(DeviceCatalog, { key: device.key, model, device, publish, receive })),
        h(VaultOffers, { model, listings, member, offline, browse: true, toggle() {}, withdrawn: new Set<string>() }));
}
let root: Element;
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
beforeEach(() => {
    root = container();
    Object.assign(globalThis, { document: { hidden: false } });
    access.state = 'open';
    access.epoch++;
    authorized = true;
    sync.config = { enabled: true };
    offers = [backup];
    infos.length = 0;
    files.length = 0;
    matches.clear();
    for (const fn of [download, prepare, request, receive]) fn.mockClear();
});
afterEach(async () => {
    await act(() => render(null, root));
    expect(invalidation.size).toBe(0);
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
});

function show(devices = [owner, node], { member = false, offline = false } = {}) {
    return act(async () => { render(h(Panel, { devices, member, offline }), root); await Promise.resolve(); });
}
function click(label: string) {
    const button = Array.from(root.getElementsByTagName('button')).find(item => item.textContent === label);
    if (!button) throw Error('Missing action ' + label);
    return act(async () => { button.click(); await Promise.resolve(); });
}
function direct() {
    return act(() => observers.get(owner.key)!.changed({
        ready: true, available: [{ id: grant.id, name: 'Live' }], request, cancel() {}
    }));
}
function delayDownload() {
    let finish!: (data: ArrayBuffer) => void;
    download.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    return () => act(async () => { finish(bytes); await Promise.resolve(); });
}

test('member guidance distinguishes offline, checking, partial and complete browser catalogs', async () => {
    offers = [];
    const laptop = { ...common, key: 'laptop', secret: 'laptop-link', name: 'Laptop' };
    const devices = [owner, node, laptop];
    const ready = (device: Device) => act(() => observers.get(device.key)!.changed({
        ready: true, available: [], request, cancel() {}
    }));
    await show(devices, { member: true, offline: true });
    expect(root.textContent).toContain('Connect to the internet to check for shared vaults.');
    await show(devices, { member: true });
    await ready(node);
    expect(root.textContent).toContain('Checking for shared vaults…');
    await ready(owner);
    expect(root.textContent).toContain('No vaults available from connected devices. Other devices may still be offline.');
    expect(root.textContent).not.toContain('No vaults shared yet.');
    await ready(laptop);
    expect(root.textContent).toContain('No vaults shared yet. Ask the vault owner to share with this device.');
    await direct();
    expect(root.textContent).not.toContain('Ask the vault owner');
    expect(root.textContent).toContain('Open shared vault');
    for (const action of [prepare, request, download, receive]) expect(action).not.toHaveBeenCalled();
});

test('a node delivers the requested backup through the original owner’s normal unlock path', async () => {
    await show();
    expect(root.textContent).toContain('Available vaults (1)');
    expect(root.textContent).toContain('Original owner · Office Mac');
    expect(root.textContent).toContain('Via NAS · Last backup');
    expect(root.textContent).not.toContain('Original owner · NAS');
    expect(prepare).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    await click('Open shared vault');
    expect(prepare).toHaveBeenCalledWith(owner, grant.id);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][0]).toBe(backup);
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive).toHaveBeenCalledWith({ source, name: grant.name, bytes });
    expect(receive.mock.calls[0][0].source).toBe(source);
    expect(receive.mock.calls[0][0].bytes).toBe(bytes);
});

test('the direct owner wins for the same ID while distinct vaults with the same name stay separate', async () => {
    offers = [backup, backup, { ...backup, grant: { ...grant, id: 'second', signature: 'second-grant' } }];
    await show();
    expect(root.getElementsByTagName('article')).toHaveLength(2);
    await direct();
    const articles = root.getElementsByTagName('article');
    expect(articles).toHaveLength(2);
    expect(articles[0].textContent).toContain('Live');
    expect(articles[0].textContent).not.toContain('Via NAS');
    expect(articles[1].textContent).toContain('Via NAS');
    await click('Open shared vault');
    expect(request).toHaveBeenCalledWith({ id: grant.id, name: 'Live' });
    expect(download).not.toHaveBeenCalled();
});

test('open, ambiguous and already stored vaults are never offered for another import', async () => {
    matches.set(grant.id, { id: 'existing' } as FileModel);
    await show();
    expect(root.getElementsByTagName('article')).toHaveLength(0);
    matches.set(grant.id, null);
    await show();
    expect(root.textContent).toContain('Multiple local copies');
    expect(root.getElementsByTagName('button')).toHaveLength(0);
    matches.clear();
    infos.push({ id: 'saved', shareSource: source });
    await show();
    expect(root.textContent).toContain('Saved in this browser.');
    expect(root.getElementsByTagName('button')).toHaveLength(0);
    expect(download).not.toHaveBeenCalled();
});

test('an open received copy is not described as an empty share', async () => {
    const file = { id: 'received' } as FileModel;
    files.push(file);
    infos.push({ id: file.id, shareSource: source });
    matches.set(grant.id, file);
    await show([owner, node], { member: true });
    await act(() => observers.get(owner.key)!.changed({
        ready: true, available: [], request, cancel() {}
    }));
    expect(root.textContent).toContain('No other vaults available.');
    expect(root.textContent).not.toContain('No vaults shared yet.');
});

test('a lock, revoked access or a replaced owner or node link prevents listing a backup', async () => {
    access.state = 'closed';
    await show();
    expect(root.textContent).not.toContain('Via NAS');
    access.state = 'open';
    authorized = false;
    await show();
    expect(root.textContent).not.toContain('Via NAS');
    authorized = true;
    await show([{ ...owner, secret: 'new' }, node]);
    expect(root.textContent).not.toContain('Via NAS');
    await show([owner, { ...node, admission: 'new' }]);
    expect(root.textContent).not.toContain('Via NAS');
    await show([owner]);
    expect(root.textContent).not.toContain('Via NAS');
});

test('cancel, return of the direct owner and session invalidation all discard a late download', async () => {
    await show();
    for (const interrupt of [
        () => click('Cancel'),
        () => direct(),
        () => act(() => { access.epoch++; for (const callback of invalidation) callback(); })
    ]) {
        const finish = delayDownload();
        await click('Open shared vault');
        expect(root.textContent).toContain('Opening shared vault…');
        const signal = download.mock.calls.at(-1)![1];
        await interrupt();
        expect(signal.aborted).toBe(true);
        await finish();
        expect(receive).not.toHaveBeenCalled();
        await act(() => observers.get(owner.key)!.changed());
    }
});

test('removing access while the owner snapshot is loading prevents the download from starting', async () => {
    let release!: (value: typeof source) => void;
    prepare.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await show();
    await click('Open shared vault');
    expect(root.textContent).toContain('Opening shared vault…');
    offers = [];
    await act(async () => { release(source); await Promise.resolve(); });
    expect(download).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
});

test('leaving the panel aborts a transfer and blocks delivery into a newly mounted panel', async () => {
    await show();
    const finish = delayDownload();
    await click('Open shared vault');
    await act(() => render(null, root));
    expect(download.mock.calls[0][1].aborted).toBe(true);
    await show();
    await finish();
    expect(receive).not.toHaveBeenCalled();
    expect(root.textContent).toContain('Open shared vault');
});

test('a changed grant or local copy created during transfer blocks handoff, even before a render', async () => {
    for (const change of [
        () => { offers = []; },
        () => { offers = [{ ...backup, grant: { ...grant, signature: 'changed' } }]; },
        () => { matches.set(grant.id, { id: 'opened' } as FileModel); },
        () => { infos.push({ id: 'stored', shareSource: source }); },
        () => { authorized = false; }
    ]) {
        matches.clear();
        infos.length = 0;
        offers = [backup];
        await show();
        const finish = delayDownload();
        await click('Open shared vault');
        change();
        await finish();
        expect(receive).not.toHaveBeenCalled();
    }
});

test('a failed download is reported without importing anything and can be retried explicitly', async () => {
    await show();
    download.mockRejectedValueOnce(Error('withdrawn'));
    await click('Open shared vault');
    expect(root.textContent).toContain('This vault is no longer available.');
    expect(receive).not.toHaveBeenCalled();
    await click('Open shared vault');
    expect(receive).toHaveBeenCalledTimes(1);
});
