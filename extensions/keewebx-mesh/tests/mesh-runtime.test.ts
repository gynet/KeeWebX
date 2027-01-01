import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import EventEmitter from 'node:events';
import { nonce } from '@keewebx/crypto';
import { offerId } from '@keewebx/sync/catalog';
import type { ReplicationOptions } from '@keewebx/sync/replication';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { Device, Peer, Removal, VaultState } from '../store';
import type { MemberLabel } from '../member-state';
import type { openCatalog } from '../discovery';
import type { CatalogSession } from '../peer-catalogs';

const browser = Object.defineProperties(new EventTarget(), {
    setTimeout: { get: () => globalThis.setTimeout },
    clearTimeout: { get: () => globalThis.clearTimeout }
});
const settings = Object.assign(new EventEmitter(), { disableOfflineStorage: false });
const storage = { getItem: mock((): string | null => null), setItem: mock(() => {}), removeItem: mock(() => {}) };
Object.assign(globalThis, { window: browser, document: new EventTarget(), localStorage: storage });
const network = { relays: ['wss://example.org'], stun: [] };
const identity = { publicKey: nonce() };
const device: Device = { name: 'Phone', key: nonce(), secret: nonce() };
const additional: Device = { name: 'Tablet', key: nonce(), secret: nonce() };
let installed: Device[];
let pendingDraft: FileModel | undefined;
const readDevices = mock(async () => installed);
const files = [{ id: 'work', active: true }, { id: 'travel', active: true }] as FileModel[];
const records = new Map<string, VaultState>();
const allowed = () => !settings.disableOfflineStorage;
const guards = new Map<string, ReplicationOptions['guard']>();
const connections = new Map<string, ReplicationOptions['guard'][]>();
interface Session {
    progress: ReplicationOptions['progress'];
    disconnected(): void;
    resumed: number;
    closed: boolean;
}
const sessions = new EventEmitter();
function nextSession(peer: Peer) {
    return new Promise<Session>(resolve => sessions.once(peer.scope + '/' + peer.key, resolve));
}
const reviewHost = mock((_model: AppModel, _file: FileModel, peer: Peer, current: () => void) => ({
    async keepLocal() { await holdWrite; current(); },
    async read() { await holdWrite; current(); return { head: 'saved', pending: peer.pendingHead }; },
    async install() { current(); }
}));
const rooms = new Set<symbol>();
type Hooks = Parameters<typeof openCatalog>[4];
let catalogPath: 'direct' | 'relay' | undefined;
let streaming = false;
let pendingLocalOffer = false;
const cooldownMs = mock(() => 0);
let holdOpen: Promise<void> | undefined;
const catalogs: {
    key: string; hooks: Hooks; stop: ReturnType<typeof mock>; refresh: ReturnType<typeof mock>;
    pause: ReturnType<typeof mock>; probe: ReturnType<typeof mock>; rename: ReturnType<typeof mock>; withdraw: ReturnType<typeof mock>
}[] = [];
mock.module('../discovery', () => ({
    async openCatalog(_model: AppModel, _transport: unknown, _network: unknown, peer: Device, hooks: Hooks) {
        const stop = mock(() => {});
        const refresh = mock(async (_id: string) => {});
        const probe = mock(() => {});
        const rename = mock(async (_name: string) => {});
        const withdraw = mock(async (_id: string) => {});
        const pause = mock(() => {});
        const connectionPath = catalogPath;
        catalogs.push({ key: peer.key, hooks, stop, refresh, pause, probe, rename, withdraw });
        if (holdOpen) await holdOpen;
        return streaming ? { stop, streaming, refresh, pause, connectionPath, probe, rename, withdraw, canWithdraw: !!peer.roster } :
            { stop, pause, connectionPath, probe, rename, get pendingLocalOffer() { return pendingLocalOffer; } };
    }
}));
const pending: Removal[] = [];
let holdWrite: Promise<void> | undefined;
let invalidate: (() => void) | undefined;

type Delivery = (peerKey: string) => Promise<void>;
const observers: { fileId: string; vaultId: string; signal: AbortSignal; deliver: Delivery }[] = [];
const wakeOutbox = mock(async () => {});
const publisher = mock(async (_db: unknown, _fileId: string, _owner: string,
    _link: { vaultId: string; peer: { key: string }; signal: AbortSignal }) => ({ wake: wakeOutbox }));
mock.module('../revisions/publisher', () => ({ browserRevisionPublisher: publisher }));
mock.module('../revisions/resume', () => ({
    observeOutbox(_db: unknown, fileId: string, vaultId: string, signal: AbortSignal, deliver: Delivery) {
        observers.push({ fileId, vaultId, signal, deliver });
    }
}));

mock.module('../owner-merge', () => ({ mergeMemberBackup: mock() }));
mock.module('../member-sync', () => ({ openMemberSync: mock() }));
const reconcileVaultName = mock(() => false);
mock.module('app/vault-sync-host', () => ({
    isWritableLocalVault: allowed, vaultRoot: (file: FileModel) => file.id, reconcileVaultName
}));
mock.module('comp/app/session-access', () => ({
    getSessionAccess: () => ({
        state: 'open',
        subscribeInvalidation(listener: () => void) {
            invalidate = listener;
            return () => { invalidate = undefined; };
        }
    })
}));
mock.module('../host', () => ({
    memberReviewStatus: async () => undefined,
    allowed, canAccessDevices: allowed, eligible: (_model: AppModel, file: FileModel) => allowed() && file.active,
    clean: (_model: AppModel, file: FileModel) => allowed() && file !== pendingDraft,
    ownsVault: allowed, vaultHost: reviewHost, reviewPlan: async () => ({ apply: async () => new ArrayBuffer(1) }),
    recoveryGuard: (_model: AppModel, _file: FileModel, current: () => void) => current
}));
const retryDelay = mock((_failures: number): number | undefined => undefined);
mock.module('@keewebx/sync/replication', () => ({
    retryDelay,
    replicate({ vault, peer, guard, progress, disconnected }: ReplicationOptions) {
        connections.set(vault, [...(connections.get(vault) ?? []), guard]);
        guards.set(vault, guard);
        const session = { progress, disconnected, resumed: 0, closed: false };
        sessions.emit(vault + '/' + peer, session);
        return {
            async close() { session.closed = true; },
            changed() {},
            resolved() { session.resumed++; progress('syncing'); }
        };
    }
}));
mock.module('@keewebx/p2p/browser', () => ({
    onBrowserDiscovery: () => () => {},
    onBrowserRoute: () => () => {},
    trystero: {
        discovery: { cooldownMs, reserveEarlyRefresh: () => false },
        open() {
            const room = Symbol();
            rooms.add(room);
            return { async send() {}, async close() { rooms.delete(room); } };
        }
    }
}));
const saveDeviceLabel = mock(async (_device: Device, _label: MemberLabel, current: () => boolean) => {
    await holdWrite;
    if (!current()) throw Error('stale pairing');
});
const saveProposedName = mock(async (_device: Device, _name: string, _current: () => boolean) => false);
const scan = mock(async () => [...pending]);
const hasMeshMembership = mock(async () => true);
mock.module('../store', () => ({
    hasMeshMembership,
    offlinePermissions: mock(), joinTransaction: mock(async () => []), storeRoster: mock(), storedRoster: mock(), commitOwnership: mock(), acknowledgeOwnership: mock(), updatePendingOffer: mock(),
    createDeviceNetwork: mock(), createMeshWithBackup: mock(), beginLeave: mock(), finishLeave: mock(), recordDeviceActivity: mock(async () => {}),
    deviceDirectory: async () => ({ network: { phase: 'joined', revision: 1, networkId: nonce(), ownerKey: identity.publicKey, role: 'owner' }, devices: [] }),
    cacheDb: async () => ({}),
    state: async (id: string) => structuredClone(records.get(id)),
    grantSecret: async (scope: string) => scope,
    inbox: async (_device: Device, recipient: string) => recipient,
    devices: readDevices, deviceIdentity: async () => identity,
    assertDeviceLinks(_store: unknown, _read: unknown, members: readonly Device[]) {
        for (const member of members) {
            if (!installed.some(d => d.key === member.key && d.secret === member.secret)) throw Error('stale pairing');
        }
    },
    removalId: (key: string, vault: string) => key + '/' + vault,
    withdrawals: mock(), withdrawalKey: mock(), isCurrentRemoval: mock(),
    pendingRemovals: scan, clearRemoval: mock(), hasGrant: mock(), withdraw: mock(),
    removeDevice: mock(), addDevice: mock(), findDevice: mock(), saveDeviceLabel, saveProposedName,
    stopGrants(_store: unknown, _id: string, record: VaultState, scope: string, selected?: Peer) {
        for (const peer of selected ? [selected] : record.peers) {
            peer.paused = true;
            pending.push({ key: peer.key, scope, token: nonce(), expires: Date.now() + 60000 });
        }
    },
    async update(id: string, edit: (record: VaultState, store: { delete(): void }) => void) {
        await holdWrite;
        edit(records.get(id)!, { delete() {} });
    }
}));
const { runtime } = await import('../runtime');
const { scope } = await import('../enrollment');
function profile(openVaults = files) {
    return runtime({ files: openVaults, settings, fileInfos: { get: () => undefined } } as unknown as AppModel);
}
function turnInput() {
    return {
        kind: 'self-hosted' as const, url: 'turn:example.org?transport=udp',
        username: String(Math.floor(Date.now() / 1000) + 180), credential: btoa('synthetic-test-value')
    };
}
async function waitForRooms(count: number) {
    const deadline = Date.now() + 2000;
    while (rooms.size !== count && Date.now() < deadline) await Bun.sleep(5);
    expect(rooms.size).toBe(count);
}
// The profile listener can open before replication starts for a given vault.
async function waitForGuard(vault: string) {
    const deadline = Date.now() + 2000;
    while (!guards.has(vault) && Date.now() < deadline) await Bun.sleep(5);
    const guard = guards.get(vault);
    expect(guard).toBeDefined();
    return guard!;
}

// Each member opens its own session after the vault's grants have been saved.
async function expectConnections(vault: string, count: number) {
    const deadline = Date.now() + 2000;
    while ((connections.get(vault)?.length ?? 0) < count && Date.now() < deadline) await Bun.sleep(5);
    expect(connections.get(vault)).toHaveLength(count);
}

beforeEach(async () => {
    pendingLocalOffer = false;
    cooldownMs.mockReset();
    pendingDraft = undefined;
    hasMeshMembership.mockReset().mockResolvedValue(true);
    readDevices.mockClear();
    installed = [device];
    catalogs.length = 0;
    streaming = false;
    catalogPath = undefined;
    holdOpen = undefined;
    connections.clear();
    sessions.removeAllListeners();
    retryDelay.mockClear();
    guards.clear();
    observers.length = 0;
    publisher.mockClear();
    wakeOutbox.mockClear();
    pending.length = 0;
    scan.mockClear();
    saveProposedName.mockClear();
    holdWrite = undefined;
    settings.disableOfflineStorage = false;
    storage.getItem.mockImplementation(() => JSON.stringify({ enabled: true, network }));
    storage.setItem.mockImplementation(() => {});
    storage.removeItem.mockImplementation(() => {});
    for (const file of files) {
        const vault = await scope(file);
        records.set(file.id, {
            peers: [{ ...device, secret: vault, scope: vault }],
            copyGrants: [{ key: device.key, id: await offerId(device, file.id), sync: true }]
        });
    }
});
afterEach(() => {
    Reflect.deleteProperty(document, 'hidden');
    expect(rooms.size).toBe(0);
    expect(settings.listenerCount('change')).toBe(0);
});

async function waitForCatalog(count = 1) {
    const deadline = performance.now() + 2000;
    while (catalogs.length < count && performance.now() < deadline) await Bun.sleep(1);
    expect(catalogs.length).toBeGreaterThanOrEqual(count);
    await Promise.resolve();
}

function ready(hooks: Hooks) {
    hooks.negotiating!();
    hooks.listing();
    hooks.changed({ available: [], ready: true });
}

function unshareAll() {
    for (const file of files) records.set(file.id, { peers: [], copyGrants: [] });
}

const settleDependency = () => new Promise<void>(resolve => setImmediate(resolve));

test('dependency readiness follows the local profile, independently of peer presence and permission to sync', async () => {
    unshareAll();
    const sync = profile();
    const detach = sync.attach();
    const stop = sync.dependency.subscribe(() => {});
    try {
        await waitForCatalog();
        await settleDependency();
        const first = sync.dependency.read();
        expect(Object.keys(first).sort()).toEqual(['enabled', 'joined', 'signal']);
        expect(first.signal!.aborted).toBe(false);
        ready(catalogs[0].hooks);
        browser.dispatchEvent(new Event('offline'));
        browser.dispatchEvent(new Event('online'));
        expect(sync.dependency.read()).toBe(first);
        expect(hasMeshMembership).toHaveBeenCalledTimes(1);
        settings.disableOfflineStorage = true;
        settings.emit('change');
        expect(first.signal!.aborted).toBe(true);
        expect(sync.dependency.read().joined).toBe(false);
        settings.disableOfflineStorage = false;
        settings.emit('change');
        await settleDependency();
        const restored = sync.dependency.read().signal!;
        expect(restored.aborted).toBe(false);
        invalidate!();
        expect(restored.aborted).toBe(true);
        await settleDependency();
        const last = sync.dependency.read().signal!;
        sync.configure(false, network);
        expect(last.aborted).toBe(true);
        expect(sync.dependency.read()).toEqual({ enabled: false, joined: false });
    } finally { stop(); detach(); }
});

test.each(['focus', 'pageshow', 'visibilitychange', 'resume', 'online'])(
    '%s retries an unavailable membership once and preserves a healthy lease', async event => {
    installed = [];
    hasMeshMembership.mockRejectedValueOnce(Error('storage unavailable'));
    const sync = profile();
    const detach = sync.attach();
    const stop = sync.dependency.subscribe(() => {});
    try {
        await settleDependency();
        expect(sync.dependency.read()).toEqual({ enabled: true, joined: false, unavailable: true });
        const target = event === 'visibilitychange' || event === 'resume' ? document : browser;
        Object.assign(document, { hidden: true });
        target.dispatchEvent(new Event(event));
        expect(sync.dependency.read().unavailable).toBe(true);
        Object.assign(document, { hidden: false });
        target.dispatchEvent(new Event(event));
        target.dispatchEvent(new Event(event));
        expect(sync.dependency.read().checking).toBe(true);
        await settleDependency();
        const restored = sync.dependency.read().signal!;
        expect(restored.aborted).toBe(false);
        target.dispatchEvent(new Event(event));
        await settleDependency();
        expect(sync.dependency.read().signal).toBe(restored);
        expect(hasMeshMembership).toHaveBeenCalledTimes(2);
    } finally { stop(); detach(); }
});

test('leaving synchronously cancels dependency jobs and a new join never revives an old lease', async () => {
    installed = [];
    const sync = profile();
    const detach = sync.attach();
    const stop = sync.dependency.subscribe(() => {});
    try {
        await settleDependency();
        const initial = sync.dependency.read().signal!;
        hasMeshMembership.mockResolvedValue(false);
        const leaving = sync.leaveNetwork({ devices: [], network: {
            phase: 'joined', role: 'member', revision: 1, networkId: nonce(), ownerKey: identity.publicKey
        } });
        expect(initial.aborted).toBe(true);
        expect(sync.dependency.read().joined).toBe(false);
        await leaving;
        await settleDependency();
        expect(sync.dependency.read()).toEqual({ enabled: true, joined: false });
        hasMeshMembership.mockResolvedValue(true);
        await sync.createNetwork();
        await settleDependency();
        const fresh = sync.dependency.read().signal!;
        expect(fresh).not.toBe(initial);
        expect(fresh.aborted).toBe(false);
        expect(initial.aborted).toBe(true);
    } finally { stop(); detach(); }
});

test('without any shared vault the app maintains one session per paired device, even with settings closed', async () => {
    unshareAll();
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        expect(catalogs.map(room => room.key)).toEqual([device.key, additional.key]);
        expect(catalogs[0].hooks.stored).toBeFunction();
        expect(catalogs[1].hooks.stored).toBeUndefined();
        clock.advance(120_000);
        for (const { key, hooks, stop } of catalogs) {
            expect(sync.peerSessions.status(key)).toBe('disconnected');
            expect(stop).not.toHaveBeenCalled();
            ready(hooks);
        }
        const changed = mock(() => {});
        const subscribe = () => sync.peerSessions.observe(additional, { changed, received: mock() });
        subscribe()();
        const leave = subscribe();
        expect(changed).toHaveBeenCalledTimes(2);
        expect(catalogs).toHaveLength(2);
        expect(connections.size).toBe(0);
        browser.dispatchEvent(new Event('focus'));
        for (const room of catalogs) {
            expect(room.probe).toHaveBeenCalledTimes(1);
            expect(room.stop).not.toHaveBeenCalled();
            expect(sync.peerSessions.status(room.key)).toBe('online');
        }
        invalidate!();
        for (const room of catalogs) {
            expect(room.hooks.current()).toBe(false);
            expect(room.stop).toHaveBeenCalledTimes(1);
            expect(sync.peerSessions.status(room.key)).toBe('disconnected');
        }
        expect(changed).toHaveBeenLastCalledWith();
        leave();
    } finally { detach(); }
});

test('storage policy suspends and resumes discovery even when no vaults are open', async () => {
    settings.disableOfflineStorage = true;
    const sync = profile([]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        clock.advance(6000);
        await Promise.resolve();
        expect(readDevices).not.toHaveBeenCalled();
        expect(catalogs).toHaveLength(0);
        settings.disableOfflineStorage = false;
        clock.advance(2000);
        await waitForCatalog();
        expect(catalogs[0].key).toBe(device.key);
        settings.disableOfflineStorage = true;
        clock.advance(2000);
        expect(catalogs[0].hooks.current()).toBe(false);
        expect(catalogs[0].stop).toHaveBeenCalledTimes(1);
    } finally { detach(); }
});

test('an authorized browser retries its own silent Headless room independently of both owners', async () => {
    const pin = { networkId: nonce(), ownerKey: device.key, roster: true } as const;
    const node: Device = { ...pin, key: nonce(), secret: nonce(), admission: nonce(), kind: 'headless', name: 'Mini' };
    installed = [{ ...pin, ...device }, { ...pin, ...additional, admission: nonce() }, node];
    const sync = profile([]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(3);
        const [networkOwner, vaultOwner, silent] = catalogs;
        clock.advance(8000);
        cooldownMs.mockReturnValueOnce(60_000);
        expect(sync.retryDevice(node.key)).toBe(false);
        pendingLocalOffer = true;
        expect(sync.retryDevice(node.key)).toBe(false);
        expect(silent.stop).not.toHaveBeenCalled();
        pendingLocalOffer = false;
        expect(sync.retryDevice(node.key)).toBe(true);
        expect(sync.retryDevice(node.key)).toBe(false);
        await waitForCatalog(4);
        expect(catalogs[3].key).toBe(node.key);
        expect(silent.stop).toHaveBeenCalledTimes(1);
        expect(networkOwner.stop).not.toHaveBeenCalled();
        expect(vaultOwner.stop).not.toHaveBeenCalled();
        catalogs[3].hooks.negotiating!();
        clock.advance(16_000);
        expect(sync.retryDevice(node.key)).toBe(false);
        ready(catalogs[3].hooks);
        expect(sync.retryDevice(node.key)).toBe(false);
        expect(sync.peerSessions.status(node.key)).toBe('online');
        expect(sync.peerSessions.status(networkOwner.key)).toBe('disconnected');
        expect(sync.peerSessions.status(vaultOwner.key)).toBe('disconnected');
        expect(catalogs[3].stop).not.toHaveBeenCalled();
        expect(catalogs).toHaveLength(4);
    } finally { detach(); }
});

test('a permission change while opening a catalog cannot leave a stopped channel occupying the peer slot', async () => {
    unshareAll();
    const opening = Promise.withResolvers<void>();
    holdOpen = opening.promise;
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const old = catalogs[0];
        settings.disableOfflineStorage = true;
        opening.resolve();
        await Bun.sleep(0);
        expect(old.stop).toHaveBeenCalledTimes(1);

        // Access was restored before the next periodic scan could see the change.
        settings.disableOfflineStorage = false;
        expect(old.hooks.current()).toBe(false);
        clock.advance(2000);
        await waitForCatalog(2);
        ready(catalogs[1].hooks);
        old.hooks.closed();
        expect(sync.peerSessions.status(device.key)).toBe('online');
        expect(catalogs[1].stop).not.toHaveBeenCalled();
    } finally { opening.resolve(); detach(); }
});

test('a browser with no open vaults keeps every paired device online independently of the picker', async () => {
    installed = [device, { ...additional, kind: 'headless' }];
    const sync = profile([]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        expect(catalogs.map(room => room.key)).toEqual([device.key, additional.key]);
        for (const room of catalogs) ready(room.hooks);
        const leave = sync.peerSessions.observe(device, { changed: mock(), received: mock() });
        leave();
        clock.advance(8000);
        expect(catalogs).toHaveLength(2);
        expect(connections.size).toBe(0);
        for (const room of catalogs) {
            expect(room.stop).not.toHaveBeenCalled();
            expect(sync.peerSessions.status(room.key)).toBe('online');
        }
    } finally { detach(); }
});

test('last seen follows the live device session even without an open vault', async () => {
    const sync = profile([]);
    using clock = deadlineClock();
    const detach = sync.attach();
    const changes = mock(() => {});
    const unsubscribe = sync.peerSessions.onLastSeen(changes);
    try {
        await waitForCatalog();
        const { hooks } = catalogs[0];
        expect(sync.peerSessions.lastSeen(device)).toBeUndefined();
        ready(hooks);
        expect(sync.peerSessions.lastSeen(device)).toBe(Date.now());
        clock.advance(25_000);
        hooks.heartbeat!('ack');
        const lastReply = Date.now();
        hooks.closed();
        clock.advance(1000);
        hooks.heartbeat!('ack');
        expect(sync.peerSessions.lastSeen(device)).toBe(lastReply);
        expect(sync.peerSessions.lastSeen({ ...device, secret: nonce() })).toBeUndefined();
        expect(changes).toHaveBeenCalled();
        sync.peerSessions.forgetActivity();
        expect(sync.peerSessions.lastSeen(device)).toBeUndefined();
    } finally { unsubscribe(); detach(); }
});

test('closing a shared vault refreshes only the affected listing and clears its receipt', async () => {
    installed = [{ ...device, kind: 'headless' }, additional];
    const file = { ...files[0] } as FileModel;
    const sync = profile([file]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [shared, other] = catalogs;
        ready(shared.hooks);
        ready(other.hooks);
        const head = nonce();
        shared.hooks.stored!(file, head);
        expect(sync.peerSessions.confirmed(device.key, file, head)).toBe(true);
        file.active = false;
        clock.advance(2000);
        await waitForCatalog(3);
        expect(catalogs[2].key).toBe(device.key);
        expect(shared.stop).toHaveBeenCalledTimes(1);
        shared.hooks.stored!(file, head);
        expect(sync.peerSessions.confirmed(device.key, file, head)).toBe(false);
        expect(other.stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(additional.key)).toBe('online');
    } finally { detach(); }
});

test('a frozen workspace resumes each paired session once without reusing a stale heartbeat', async () => {
    unshareAll();
    installed = [device, additional];
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog(2);
        for (const room of catalogs) ready(room.hooks);
        document.dispatchEvent(new Event('freeze'));
        for (const room of catalogs) {
            expect(room.stop).toHaveBeenCalledTimes(1);
            expect(sync.peerSessions.status(room.key)).toBe('disconnected');
        }
        document.dispatchEvent(new Event('resume'));
        browser.dispatchEvent(new Event('pageshow'));
        await waitForCatalog(4);
        expect(catalogs.map(room => room.key)).toEqual([device.key, additional.key, device.key, additional.key]);
        for (const room of catalogs.slice(0, 2)) {
            room.hooks.heartbeat!('ack');
            expect(sync.peerSessions.status(room.key)).toBe('disconnected');
        }
        for (const room of catalogs.slice(2)) {
            ready(room.hooks);
            expect(sync.peerSessions.status(room.key)).toBe('online');
        }
    } finally { detach(); }
});

test('returning to the foreground finds a pairing added after an empty scan without polling storage', async () => {
    unshareAll();
    installed = [];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await Bun.sleep(0);
        hasMeshMembership.mockReset().mockResolvedValue(true);
    readDevices.mockClear();
        installed = [{ ...device, kind: 'headless' }];
        for (let i = 0; i < 12; i++) {
            clock.advance(5000);
            sync.peerSessions.wake(true);
        }
        expect(readDevices).not.toHaveBeenCalled();
        browser.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        browser.dispatchEvent(new Event('pageshow'));
        expect(readDevices).toHaveBeenCalledTimes(1);
        await waitForCatalog();
        expect(catalogs[0].hooks.stored).toBeFunction();
        ready(catalogs[0].hooks);
        browser.dispatchEvent(new Event('focus'));
        expect(readDevices).toHaveBeenCalledTimes(1);
        expect(catalogs[0].stop).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('a manual rescan connects newly saved devices and keeps a live channel intact', async () => {
    unshareAll();
    installed = [additional];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        ready(catalogs[0].hooks);
        installed = [additional, { ...device, kind: 'headless' }];
        hasMeshMembership.mockReset().mockResolvedValue(true);
    readDevices.mockClear();
        sync.peerSessions.rescan();
        clock.advance(2000);
        await waitForCatalog(2);
        expect(readDevices).toHaveBeenCalledTimes(1);
        expect(catalogs[0].stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(additional.key)).toBe('online');
        expect(catalogs[1].key).toBe(device.key);
        expect(catalogs[1].hooks.stored).toBeFunction();
    } finally { detach(); }
});

test('a sleep gap supersedes a stuck device scan and ignores its late result', async () => {
    unshareAll();
    const stale = Promise.withResolvers<Device[]>();
    readDevices.mockReturnValueOnce(stale.promise);
    installed = [additional];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await Bun.sleep(0);
        expect(catalogs).toHaveLength(0);
        hasMeshMembership.mockReset().mockResolvedValue(true);
    readDevices.mockClear();
        clock.sleep(46_000);
        clock.advance(0);
        expect(readDevices).toHaveBeenCalledTimes(1);
        await waitForCatalog();
        ready(catalogs[0].hooks);
        stale.resolve([device]);
        await Bun.sleep(0);
        expect(catalogs.map(room => room.key)).toEqual([additional.key]);
        expect(catalogs[0].stop).not.toHaveBeenCalled();
    } finally { stale.resolve([]); detach(); }
});

test('foreground reconciliation retires removed, re-paired and reclassified devices but preserves renames', async () => {
    unshareAll();
    const old = { ...device, kind: 'headless' as const };
    installed = [old, additional];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [previous, healthy] = catalogs;
        ready(previous.hooks);
        ready(healthy.hooks);
        const head = nonce();
        previous.hooks.stored!(files[0], head);
        expect(sync.peerSessions.confirmed(device.key, files[0], head)).toBe(true);
        const replacement = { ...old, secret: nonce() };
        const renamed = { ...additional, name: 'Tablet B' };
        installed = [replacement, renamed];
        browser.dispatchEvent(new Event('focus'));
        await Bun.sleep(0);
        expect(previous.stop).toHaveBeenCalledTimes(1);
        expect(previous.hooks.current()).toBe(false);
        previous.hooks.stored!(files[0], head);
        expect(sync.peerSessions.confirmed(device.key, files[0], head)).toBe(false);
        ready(catalogs[2].hooks);
        installed = [{ ...replacement, kind: 'mobile' }, renamed];
        clock.advance(6000);
        browser.dispatchEvent(new Event('focus'));
        await waitForCatalog(4);
        expect(catalogs[2].stop).toHaveBeenCalledTimes(1);
        expect(catalogs[3].hooks.stored).toBeUndefined();
        ready(catalogs[3].hooks);
        installed = [renamed];
        clock.advance(6000);
        browser.dispatchEvent(new Event('focus'));
        await Bun.sleep(0);
        expect(catalogs[3].stop).toHaveBeenCalledTimes(1);
        expect(sync.peerSessions.status(device.key)).toBe('disconnected');
        expect(healthy.stop).not.toHaveBeenCalled();
        expect(catalogs).toHaveLength(4);
    } finally { detach(); }
});

test('foreground events refresh stale silent discovery once, without waking an active backoff', async () => {
    unshareAll();
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const initial = catalogs[0];
        clock.advance(4999);
        browser.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
        expect(initial.stop).not.toHaveBeenCalled();
        clock.advance(1);
        browser.dispatchEvent(new Event('focus'));
        expect(initial.stop).not.toHaveBeenCalled();
        document.dispatchEvent(new Event('visibilitychange'));
        browser.dispatchEvent(new Event('pageshow'));
        browser.dispatchEvent(new Event('focus'));
        expect(initial.stop).toHaveBeenCalledTimes(1);
        await waitForCatalog(2);
        expect(catalogs).toHaveLength(2);
        initial.hooks.closed();
        const retry = catalogs[1];
        expect(retry.stop).not.toHaveBeenCalled();
        retry.hooks.unreachable!();
        browser.dispatchEvent(new Event('focus'));
        sync.peerSessions.wake(true);
        clock.advance(2000);
        expect(catalogs).toHaveLength(2);
        clock.advance(4000);
        await waitForCatalog(3);
        ready(catalogs[2].hooks);
        expect(sync.peerSessions.status(device.key)).toBe('online');
    } finally { detach(); }
});

test('network quality updates cannot starve negotiation, but sleep and offline still recover', async () => {
    unshareAll();
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const negotiating = catalogs[0];
        negotiating.hooks.negotiating!();
        // The browser can report a different RTT every few seconds. A new
        // direct attempt on each change would never reach relay fallback.
        for (let i = 0; i < 12; i++) {
            clock.advance(5000);
            sync.peerSessions.wake(true);
        }
        expect(negotiating.stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(device.key)).toBe('connecting');
        clock.sleep(46_000);
        document.dispatchEvent(new Event('resume'));
        expect(negotiating.stop).toHaveBeenCalledTimes(1);
        await waitForCatalog(2);
        catalogs[1].hooks.negotiating!();
        browser.dispatchEvent(new Event('offline'));
        expect(catalogs[1].stop).toHaveBeenCalledTimes(1);
        browser.dispatchEvent(new Event('online'));
        await waitForCatalog(3);
        ready(catalogs[2].hooks);
        expect(sync.peerSessions.status(device.key)).toBe('online');
    } finally { detach(); }
});

test('network switches coalesce during discovery and retire late opens without replacing a healthy channel', async () => {
    unshareAll();
    installed = [device, additional];
    const connection = new EventTarget();
    const previous = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
    const opening = Promise.withResolvers<void>();
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [healthy, waiting] = catalogs;
        ready(healthy.hooks);
        holdOpen = opening.promise;
        connection.dispatchEvent(new Event('change'));
        await waitForCatalog(3);
        expect(waiting.stop).toHaveBeenCalledTimes(1);
        clock.advance(5000);
        connection.dispatchEvent(new Event('change'));
        expect(catalogs).toHaveLength(3);
        clock.advance(40_000);
        healthy.hooks.heartbeat!('ack');
        holdOpen = undefined;
        connection.dispatchEvent(new Event('change'));
        await waitForCatalog(4);
        ready(catalogs[3].hooks);
        opening.resolve();
        await Bun.sleep(0);
        expect(catalogs[2].stop).toHaveBeenCalledTimes(1);
        expect(catalogs[3].stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(additional.key)).toBe('online');
        expect(healthy.probe).toHaveBeenCalledTimes(3);
        expect(healthy.stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(device.key)).toBe('online');
    } finally {
        opening.resolve();
        detach();
        if (previous) Object.defineProperty(navigator, 'connection', previous);
        else Reflect.deleteProperty(navigator, 'connection');
    }
});

test('an import has a fixed deadline and an old cancel action cannot stop the next session', async () => {
    unshareAll();
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    let view: CatalogSession | undefined;
    const leave = sync.peerSessions.observe(device, { changed: next => { view = next; }, received: mock() });
    try {
        await waitForCatalog();
        const room = catalogs[0];
        ready(room.hooks);
        const requested = { id: nonce(), name: 'First' };
        const state = { ready: true, available: [requested], requested };
        room.hooks.changed(state);
        const cancel = view!.cancel;
        clock.advance(60_000);
        room.hooks.heartbeat!('ack');
        room.hooks.changed({ ...state, available: [requested, { id: nonce(), name: 'Second' }] });
        clock.advance(29_999);
        expect(room.stop).not.toHaveBeenCalled();
        clock.advance(1);
        expect(room.stop).toHaveBeenCalledTimes(1);
        clock.advance(2000);
        await waitForCatalog(2);
        ready(catalogs[1].hooks);
        cancel();
        expect(catalogs[1].stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(device.key)).toBe('online');
    } finally { leave(); detach(); }
});

for (const outcome of ['cancelled', 'accepted'] as const) {
    test(`reopening the picker retries only unclaimed offers (unlock ${outcome})`, async () => {
        unshareAll();
        streaming = true;
        installed = [device, additional];
        const sync = profile();
        using clock = deadlineClock();
        const detach = sync.attach();
        const observer = { changed: mock(), received: mock() };
        let leave = sync.peerSessions.observe(device, observer);
        try {
            await waitForCatalog(2);
            const [owner, other] = catalogs;
            ready(owner.hooks);
            ready(other.hooks);
            const offer = { id: nonce(), name: 'Travel' };
            const bytes = new ArrayBuffer(32);
            owner.hooks.changed({ ready: true, available: [offer], requested: offer });
            // The wire protocol consumes the offer before handing it to the unlock screen.
            owner.hooks.changed({ ready: true, available: [] });
            owner.hooks.received(offer, bytes);
            expect(observer.received).toHaveBeenCalledWith(offer, bytes);
            leave();
            expect(owner.stop).not.toHaveBeenCalled();
            if (outcome === 'accepted') sync.peerSessions.accepted(device.key, offer.id);
            leave = sync.peerSessions.observe(device, observer);
            clock.advance(6000);
            const retry = outcome === 'cancelled';
            expect(owner.stop).toHaveBeenCalledTimes(retry ? 1 : 0);
            expect(catalogs.map(room => room.key)).toEqual(retry ?
                [device.key, additional.key, device.key] : [device.key, additional.key]);
            expect(other.stop).not.toHaveBeenCalled();
            expect(sync.peerSessions.status(additional.key)).toBe('online');
        } finally { leave(); detach(); }
    });
}

test('vault confirmation and device presence remain independent across a disconnect', async () => {
    const file = files[0];
    const opening = nextSession(records.get(file.id)!.peers[0]);
    const sync = profile(), detach = sync.attach();
    try {
        const editor = await opening;
        await waitForCatalog();
        const { hooks } = catalogs[0];
        ready(hooks);
        expect(sync.status(file, device)).toBe('waiting');
        expect(sync.peerSessions.status(device.key)).toBe('online');
        editor.progress('confirmed');
        hooks.closed();
        expect(sync.status(file, device)).toBe('confirmed');
        expect(sync.peerSessions.status(device.key)).toBe('disconnected');
    } finally { detach(); }
});

test('a returning peer wakes its exhausted editor once without resetting other devices or reviews', async () => {
    const [file, sibling] = files;
    const { peers } = records.get(file.id)!;
    const [target] = peers;
    const other = { ...additional, scope: target.scope, secret: target.secret };
    peers.push(other);
    installed.push(additional);
    const opening = Promise.all([nextSession(target), nextSession(other), nextSession(records.get(sibling.id)!.peers[0])]);
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        const [first, unrelated, review] = await opening;
        await waitForCatalog(2);
        for (const room of catalogs) ready(room.hooks);
        review.progress('review');
        catalogs[0].hooks.closed();
        // No further timer-based retries for either editor.
        first.disconnected();
        unrelated.disconnected();
        clock.advance(6000);
        await waitForCatalog(3);
        const returning = catalogs[2];
        expect(returning.key).toBe(target.key);
        returning.hooks.negotiating!();
        expect(sync.status(file, device)).toBe('failed');

        const reopening = nextSession(target);
        ready(returning.hooks);
        expect(sync.status(file, device)).toBe('waiting');
        clock.advance(2000);
        const second = await reopening;
        first.disconnected();
        expect(second.closed).toBe(false);
        expect(sync.status(file, additional)).toBe('failed');
        expect(sync.status(sibling, device)).toBe('review');
        expect(review.closed).toBe(false);
        expect(review.resumed).toBe(0);

        // An unrelated catalog update or a heartbeat is not a new connection.
        second.disconnected();
        returning.hooks.changed({ ready: true, available: [{ id: nonce(), name: 'Other' }] });
        returning.hooks.heartbeat!('ack');
        clock.advance(4000);
        expect(sync.status(file, device)).toBe('failed');
        expect(connections.get(target.scope!)).toHaveLength(3);
    } finally { detach(); }
});

test('browser discovery retries only the failed peer and ignores stale callbacks after recovery', async () => {
    unshareAll();
    installed = [{ ...device, kind: 'mobile' }, { ...additional, kind: 'desktop' }];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [lost, healthy] = catalogs;
        ready(healthy.hooks);
        lost.hooks.negotiating!();
        lost.hooks.unreachable!();
        expect(lost.stop).toHaveBeenCalledTimes(1);
        expect(sync.peerSessions.status(lost.key)).toBe('disconnected');
        clock.advance(2000);
        expect(catalogs).toHaveLength(2);
        clock.advance(4000);
        await waitForCatalog(3);
        const retried = catalogs[2];
        expect(retried.key).toBe(lost.key);
        retried.hooks.negotiating!();
        lost.hooks.changed({ available: [], ready: true });
        lost.hooks.heartbeat!('ack');
        expect(sync.peerSessions.status(lost.key)).toBe('connecting');
        retried.hooks.listing();
        retried.hooks.changed({ available: [], ready: true });
        lost.hooks.closed();
        expect(sync.peerSessions.status(lost.key)).toBe('online');
        retried.hooks.closed();
        clock.advance(6000);
        await waitForCatalog(4);
        expect(catalogs.map(room => room.key)).toEqual([lost.key, healthy.key, lost.key, lost.key]);
        expect(sync.peerSessions.status(healthy.key)).toBe('online');
        expect(healthy.stop).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('new browser shares use the existing catalog and subsequent saves stay on the vault channel', async () => {
    unshareAll();
    streaming = true;
    installed = [device, additional];
    const file = files[0], stamp = file.editSeq;
    const id = await offerId(device, file.id);
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        for (const room of catalogs) ready(room.hooks);
        await sync.allowCopies(file, [device], true);
        expect(catalogs[0].refresh).toHaveBeenCalledWith(id);
        file.editSeq = 1;
        clock.advance(2000);
        expect(catalogs[0].refresh).toHaveBeenCalledTimes(1);
        expect(catalogs[1].refresh).not.toHaveBeenCalled();
        expect(catalogs).toHaveLength(2);
        for (const room of catalogs) expect(room.stop).not.toHaveBeenCalled();
    } finally { file.editSeq = stamp; detach(); }
});

test('one share adds browser and Headless grants together and stops both without altering another vault', async () => {
    unshareAll();
    installed = [device, { ...additional, kind: 'headless' }];
    streaming = true;
    const [file, sibling] = files;
    const sync = profile();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        for (const room of catalogs) ready(room.hooks);
        await sync.allowCopies(file, installed, true);
        const record = records.get(file.id)!;
        const expected = await Promise.all(installed.map(async member => ({
            key: member.key, id: await offerId(member, file.id), sync: true
        })));
        expect(record.copyGrants).toEqual(expected);
        expect(record.peers.map(p => p.key)).toEqual(installed.map(d => d.key));
        for (const [index, room] of catalogs.entries()) {
            expect(room.refresh).toHaveBeenCalledWith(expected[index].id);
            expect(room.stop).not.toHaveBeenCalled();
        }
        const vault = await scope(file);
        const guard = await waitForGuard(vault);
        guard('send');
        expect(sync.status(file, device)).toBe('waiting');
        expect(connections.get(vault)).toHaveLength(1);
        await sync.allowCopies(file, installed, false);
        expect(() => guard('apply')).toThrow();
        expect(record.copyGrants).toEqual([]);
        expect(record.peers.every(p => p.paused)).toBe(true);
        expect(pending.map(p => p.key)).toEqual(installed.map(d => d.key));
        expect(records.get(sibling.id)).toEqual({ peers: [], copyGrants: [] });
    } finally { detach(); }
});

test('changing sharing modes replaces just the selected grants in one operation', async () => {
    unshareAll();
    const backup: Device = { ...device, kind: 'headless', roster: true };
    installed = [backup, additional];
    streaming = true;
    const [file] = files;
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog(2);
        const keys = () => records.get(file.id)!.copyGrants?.map(grant => grant.key);
        await sync.allowCopies(file, [additional], true);
        await sync.allowCopies(file, [backup], true, [additional]);
        expect(keys()).toEqual([backup.key]);
        await sync.allowCopies(file, [additional], true, []);
        expect(keys()).toEqual([backup.key, additional.key]);
        await expect(sync.allowCopies(file, [backup], true, [backup])).rejects.toThrow('invalid selection');
        expect(keys()).toEqual([backup.key, additional.key]);
        pendingDraft = file;
        await sync.allowCopies(file, [], true, [additional]);
        expect(keys()).toEqual([backup.key]);
        await sync.allowCopies(file, [], true, [backup]);
        expect(keys()).toEqual([]);
    } finally { detach(); }
});

test('a new full Mesh share commits and withdraws history alongside the editor grant', async () => {
    unshareAll();
    const networkId = nonce();
    const membership = { networkId, ownerKey: identity.publicKey, roster: true } as const;
    const backup: Device = { ...device, ...membership, kind: 'headless' };
    const member: Device = { ...additional, ...membership };
    installed = [backup, member];
    streaming = true;
    const [file] = files;
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog(2);
        const record = records.get(file.id)!;
        await sync.allowCopies(file, [backup], true);
        expect(record.historyShare).toBeUndefined();
        await sync.allowCopies(file, [member], true, [], installed);
        expect(record.historyShare).toMatchObject({ networkId, vaultId: await scope(file) });
        await sync.allowCopies(file, [], true, [member]);
        expect(record.historyShare).toBeUndefined();
        expect(record.copyGrants?.map(g => g.key)).toEqual([backup.key]);

        // A newly opened window must not silently upgrade an older live-only share.
        await sync.allowCopies(file, [member], true);
        await expect(sync.allowCopies(file, [member], true, [], installed)).rejects.toThrow('sharing changed');
        expect(record.historyShare).toBeUndefined();
    } finally { detach(); }
});

test('a Mesh share and an older Headless backup on the same vault can be stopped independently', async () => {
    unshareAll();
    const backup: Device = { ...device, kind: 'headless' };
    const member: Device = { ...additional, networkId: nonce(), ownerKey: identity.publicKey, roster: true };
    installed = [backup, member];
    streaming = true;
    const [file] = files;
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [legacy, mesh] = catalogs;
        ready(legacy.hooks);
        ready(mesh.hooks);
        const record = records.get(file.id)!;
        await sync.allowCopies(file, [backup], true);
        const original = [{ key: backup.key, id: await offerId(backup, file.id), sync: true }];
        expect(record.copyGrants).toEqual(original);
        await sync.allowCopies(file, [member], true);
        await sync.allowCopies(file, [member], false);
        expect(record.copyGrants).toEqual(original);
        expect(record.peers.filter(p => !p.paused).map(p => p.key)).toEqual([backup.key]);
        expect(legacy.stop).not.toHaveBeenCalled();
        expect(legacy.withdraw).not.toHaveBeenCalled();
        expect(mesh.withdraw).toHaveBeenCalledWith(await offerId(member, file.id));

        await sync.allowCopies(file, [member], true);
        await sync.allowCopies(file, [backup], false);
        expect(record.copyGrants).toEqual([{ key: member.key, id: await offerId(member, file.id), sync: true }]);
        expect(record.peers.filter(p => !p.paused).map(p => p.key)).toEqual([member.key]);
        expect(mesh.withdraw).toHaveBeenCalledTimes(1);
        expect(mesh.stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(member.key)).toBe('online');
    } finally { detach(); }
});

test('two vaults can independently start and stop sharing with the same members at once', async () => {
    unshareAll();
    installed = [device, additional];
    streaming = true;
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog(2);
        for (const room of catalogs) ready(room.hooks);
        await Promise.all(files.map(file => sync.allowCopies(file, installed, true)));
        for (const file of files) {
            const vault = await scope(file);
            expect(records.get(file.id)!.copyGrants).toHaveLength(2);
            await expectConnections(vault, 2);
        }
        for (const room of catalogs) expect(room.refresh).toHaveBeenCalledTimes(2);
        await Promise.all(files.map(file => sync.allowCopies(file, installed, false)));
        for (const file of files) {
            expect(records.get(file.id)!.copyGrants).toEqual([]);
            for (const guard of connections.get(await scope(file))!) expect(() => guard('send')).toThrow();
        }
        expect(pending).toHaveLength(4);
    } finally { detach(); }
});

test('a changed pairing during a bulk share leaves existing grants intact and no partial additions', async () => {
    installed = [device, additional];
    const [file] = files;
    records.get(file.id)!.peers[0].grantId = nonce();
    const before = structuredClone(records.get(file.id));
    const sync = profile();
    const detach = sync.attach();
    const held = Promise.withResolvers<void>();
    try {
        await waitForCatalog(2);
        holdWrite = held.promise;
        const change = sync.allowCopies(file, installed, true);
        installed = [device, { ...additional, secret: nonce() }];
        held.resolve();
        await expect(change).rejects.toThrow('stale pairing');
        expect(records.get(file.id)).toEqual(before);
        expect(pending).toEqual([]);
    } finally { held.resolve(); detach(); }
});

test('an existing browser grant omitted during a draft is offered once when the vault becomes clean', async () => {
    streaming = true;
    const file = files[0], stamp = file.editSeq;
    const id = records.get(file.id)!.copyGrants![0].id;
    const opening = nextSession(records.get(file.id)!.peers[0]);
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await opening;
        await waitForCatalog();
        const { hooks, refresh, stop } = catalogs[0];
        pendingDraft = file;
        hooks.negotiating!();
        hooks.listing();
        hooks.deferred(new Set([id]));
        hooks.changed({ available: [], ready: true });
        clock.advance(4000);
        expect(refresh).not.toHaveBeenCalled();
        pendingDraft = undefined;
        // A refresh for another vault can complete before this vault's next tick.
        hooks.deferred(new Set([nonce()]));
        clock.advance(2000);
        expect(refresh).toHaveBeenCalledWith(id);
        file.editSeq = 1;
        clock.advance(4000);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        expect(catalogs).toHaveLength(1);
    } finally { pendingDraft = undefined; file.editSeq = stamp; detach(); }
});

test('a new share and each saved version refresh only the authorized node without an open panel', async () => {
    installed = [{ ...device, kind: 'headless' }, { ...additional, kind: 'headless' }];
    const file = files[0], stamp = file.editSeq;
    records.get(file.id)!.copyGrants = [];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        for (const room of catalogs) room.hooks.listing();
        file.editSeq = 1;
        clock.advance(2000);
        expect(catalogs).toHaveLength(2);
        await sync.allowCopies(file, [device], true);
        expect(catalogs[0].stop).toHaveBeenCalledTimes(1);
        clock.advance(2000);
        await Promise.resolve(); // The newly opened channel has returned to the runtime.
        catalogs[2].hooks.listing();
        file.editSeq++;
        clock.advance(4000);
        expect(catalogs[2].stop).toHaveBeenCalledTimes(1);
        expect(catalogs[1].stop).not.toHaveBeenCalled();
        expect(catalogs.map(room => room.key)).toEqual([device.key, additional.key, device.key, device.key]);
        browser.dispatchEvent(new Event('offline'));
        expect(catalogs.every(room => !room.hooks.current())).toBe(true);
    } finally {
        file.editSeq = stamp;
        detach();
    }
});

test('Headless roles are fixed and renames preserve both backup and browser sessions', async () => {
    unshareAll();
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [node, other] = catalogs;
        ready(node.hooks);
        ready(other.hooks);
        const before = sync.deviceListVersion;
        saveDeviceLabel.mockClear();
        await expect(sync.labelDevice(installed[0], { kind: 'mobile' })).rejects.toThrow('fixed peer role');
        await expect(sync.labelDevice(installed[0], { kind: undefined })).rejects.toThrow('fixed peer role');
        const forged = { kind: 'headless' } as unknown as MemberLabel;
        await expect(sync.labelDevice(additional, forged)).rejects.toThrow('fixed peer role');
        expect(saveDeviceLabel).not.toHaveBeenCalled();
        expect(sync.deviceListVersion).toBe(before);
        await sync.labelDevice(installed[0], { name: '  Mini  ' });
        expect(saveDeviceLabel).toHaveBeenCalledWith(installed[0], { name: 'Mini' }, expect.any(Function));
        clock.advance(10_000);
        expect(catalogs).toHaveLength(2);
        expect(node.stop).not.toHaveBeenCalled();
        expect(other.stop).not.toHaveBeenCalled();
        expect(node.hooks.stored).toBeDefined();
        expect(other.hooks.stored).toBeUndefined();
        expect(sync.peerSessions.status(device.key)).toBe('online');
    } finally { detach(); }
});

test('a live withdrawal stops one vault without restarting the member heartbeat', async () => {
    streaming = true;
    installed = [{ ...device, roster: true }];
    const sync = profile();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const live = catalogs[0];
        ready(live.hooks);
        const id = await offerId(device, files[0].id);
        await sync.allowCopies(files[0], installed, false);
        expect(live.withdraw).toHaveBeenCalledWith(id);
        expect(records.get(files[0].id)!.copyGrants).toEqual([]);
        expect(records.get(files[1].id)!.copyGrants).toHaveLength(1);
        await sync.allowCopies(files[0], installed, true);
        expect(live.refresh).toHaveBeenCalledWith(id);
        expect(live.stop).not.toHaveBeenCalled();
        expect(sync.peerSessions.status(device.key)).toBe('online');
    } finally { detach(); }
});

test('a slow withdrawal holds only the affected peer until its old grant is gone', async () => {
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile();
    const held = Promise.withResolvers<void>();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        ready(catalogs[1].hooks);
        holdWrite = held.promise;
        const pending = sync.allowCopies(files[0], [device], false);
        expect(catalogs[0].hooks.current()).toBe(false);
        clock.advance(6000);
        await Promise.resolve();
        expect(catalogs).toHaveLength(2);
        expect(sync.peerSessions.status(additional.key)).toBe('online');
        held.resolve();
        await pending;
        expect(records.get(files[0].id)!.copyGrants).toEqual([]);
        expect(catalogs.map(room => room.key)).toEqual([device.key, additional.key, device.key]);
        expect(catalogs[1].stop).not.toHaveBeenCalled();
    } finally { held.resolve(); detach(); }
});

test('restoring a grant during a Headless read or after its receipt does not resend that version', async () => {
    streaming = true;
    installed = [{ ...device, kind: 'headless', roster: true }];
    const file = { ...files[0], editSeq: 1 } as FileModel;
    const grants = records.get(file.id)!.copyGrants!;
    const { id, key } = grants[0];
    // The device link can see a newly unlocked vault before the next runtime tick.
    const sync = profile([]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const { hooks, refresh, withdraw } = catalogs[0];
        ready(hooks);
        const peers = sync.peerSessions;
        const head = nonce();
        hooks.reading!(id, file);
        peers.track(file, grants);
        expect(peers.confirmed(key, file, head)).toBe(false);
        hooks.stored!(file, head);
        peers.track(file, grants);
        expect(peers.confirmed(key, file, head)).toBe(true);
        expect(refresh).not.toHaveBeenCalled();

        file.editSeq++;
        peers.savedVersion(file);
        peers.savedVersion(file);
        expect(refresh.mock.calls).toEqual([[id]]);
        hooks.reading!(id, file);
        peers.closedVault(file);
        expect(withdraw).toHaveBeenCalledWith(id);
        peers.track(file, grants);
        expect(refresh.mock.calls).toEqual([[id], [id]]);

        hooks.reading!(id, file);
        peers.restart(key);
        clock.advance(2000);
        await waitForCatalog(2);
        ready(catalogs[1].hooks);
        peers.track(file, grants);
        expect(catalogs[1].refresh.mock.calls).toEqual([[id]]);
    } finally { detach(); }
});

test('one Headless channel carries saves, wake probes and exact version receipts without an editor room', async () => {
    streaming = true;
    installed = [{ ...device, kind: 'headless' }];
    const sync = profile();
    const file = files[0], stamp = file.editSeq;
    const id = records.get(file.id)!.copyGrants![0].id;
    const head = nonce(), key = device.key;
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const { hooks, stop, refresh, probe } = catalogs[0];
        expect(sync.peerSessions.status(key)).toBe('disconnected');
        hooks.negotiating!();
        expect(sync.peerSessions.status(key)).toBe('connecting');
        hooks.listing();
        hooks.changed({ available: [], ready: true });
        expect(sync.peerSessions.status(key)).toBe('online');
        expect(sync.peerSessions.confirmed(key, file, head)).toBe(false);
        hooks.stored!(file, head);
        expect(sync.peerSessions.confirmed(key, file, head)).toBe(true);
        expect(sync.peerSessions.confirmed(key, file, nonce())).toBe(false);
        browser.dispatchEvent(new Event('focus'));
        expect(probe).toHaveBeenCalledTimes(1);
        file.editSeq = 5;
        clock.advance(2000);
        expect(refresh).toHaveBeenCalledWith(id);
        expect(sync.peerSessions.confirmed(key, file, head)).toBe(false);
        expect(sync.peerSessions.status(key)).toBe('online');
        expect(stop).not.toHaveBeenCalled();
        hooks.heartbeat!('ack');
        clock.advance(44_999);
        expect(sync.peerSessions.status(key)).toBe('online');
        clock.advance(1);
        expect(sync.peerSessions.status(key)).toBe('disconnected');
        hooks.heartbeat!('ack');
        expect(sync.peerSessions.status(key)).toBe('online');
        expect(sync.peerSessions.confirmed(key, file, head)).toBe(false);
        expect(catalogs).toHaveLength(1);
        expect(connections.size).toBe(0);
        hooks.closed();
        expect(sync.peerSessions.status(key)).toBe('disconnected');
        hooks.heartbeat!('ack');
        hooks.stored!(file, head);
        expect(sync.peerSessions.status(key)).toBe('disconnected');
        expect(sync.peerSessions.confirmed(key, file, head)).toBe(false);
    } finally { file.editSeq = stamp; detach(); }
});

test('management is local until requested and expires on lock, replacement or storage policy change', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        await waitForRooms(1);
        const first = await sync.manageNetwork();
        const next = await sync.manageNetwork();
        expect(first.signal.aborted).toBe(true);
        await expect(first.open()).rejects.toThrow('network session closed');
        expect(next.signal.aborted).toBe(false);
        expect(rooms.size).toBe(1);
        invalidate!();
        expect(next.signal.aborted).toBe(true);
        const current = await sync.manageNetwork();
        settings.disableOfflineStorage = true;
        settings.emit('change');
        expect(current.signal.aborted).toBe(true);
        await expect(sync.manageNetwork()).rejects.toThrow('management unavailable');
    } finally { detach(); }
});

test('a second device cannot supersede pending history repair and cancel releases the slot', async () => {
    const sync = profile();
    const detach = sync.attach();
    const job = new AbortController();
    try {
        const pending = sync.repairHistory(device.key, job.signal);
        expect(sync.catalogBusy).toBe(true);
        const other = sync.repairHistory(nonce(), new AbortController().signal);
        const setup = sync.finishCatalog(nonce(), new AbortController().signal);
        job.abort(new Error('canceled by user'));
        await expect(other).rejects.toThrow('catalog operation in progress');
        await expect(setup).rejects.toThrow('catalog operation in progress');
        await expect(pending).rejects.toThrow('canceled by user');
        expect(sync.catalogBusy).toBe(false);
        await expect(sync.repairHistory(device.key, job.signal)).rejects.toThrow('canceled by user');
        expect(sync.catalogBusy).toBe(false);
    } finally { detach(); }
});

test('a superseded or detached management request cannot open a session after an asynchronous read', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const superseded = sync.manageNetwork();
        const latest = sync.manageNetwork();
        await expect(superseded).rejects.toThrow('management unavailable');
        const active = await latest;
        expect(active.signal.aborted).toBe(false);
        const pending = sync.manageNetwork();
        sync.refresh();
        await expect(pending).rejects.toThrow('management unavailable');
        expect(active.signal.aborted).toBe(true);
    } finally { detach(); }
    await expect(sync.manageNetwork()).rejects.toThrow('management unavailable');
});

test('adding a second editor leaves the first editor and the storage queue connected', async () => {
    const file = files[0], vault = await scope(file);
    records.get(file.id)!.storageGrants = [{ key: nonce(), scope: vault, grantId: nonce() }];
    installed.push(additional);
    const sync = profile(), detach = sync.attach();
    try {
        const original = await waitForGuard(vault);
        const queue = await waitForObserver(0);
        const version = sync.receiptVersion(file);
        await sync.share(file, additional, true);
        await expectConnections(vault, 2);
        original('send');
        expect(sync.status(file, additional)).toBe('waiting');
        expect(sync.receiptVersion(file)).not.toBe(version);
        expect(queue.signal.aborted).toBe(false);
        expect(observers).toHaveLength(1);
    } finally { detach(); }
});

test('closing the runtime before commit cannot start a new session or lose the existing editor', async () => {
    const file = files[0], vault = await scope(file);
    installed.push(additional);
    const sync = profile(), detach = sync.attach();
    const write = Promise.withResolvers<void>();
    let adding: Promise<void>;
    try {
        const initial = await waitForGuard(vault);
        holdWrite = write.promise;
        adding = sync.share(file, additional, true);
        initial('send');
        await expect(sync.share(file, additional, true)).rejects.toThrow('vault change in progress');
    } finally {
        detach();
        write.resolve();
    }
    await expect(adding).rejects.toThrow('stale device');
    expect(sync.status(file, additional)).toBeUndefined();
    expect(records.get(file.id)!.peers).toHaveLength(1);
    expect(connections.get(vault)).toHaveLength(1);
});

for (const decision of ['keep', 'merge']) {
    test(`${decision} pauses only the reviewed vault and keeps other deliveries running`, async () => {
        const [file, other] = files;
        const peer = records.get(file.id)!.peers[0];
        const sibling = await scope(other);
        records.get(other.id)!.storageGrants = [{ key: nonce(), scope: sibling, grantId: nonce() }];
        const sync = profile(), detach = sync.attach();
        const write = Promise.withResolvers<void>();
        try {
            const previous = await waitForGuard(peer.scope!);
            const connected = await waitForGuard(sibling);
            const queue = await waitForObserver(0);
            const version = sync.receiptVersion(other);
            guards.delete(peer.scope!);
            holdWrite = write.promise;
            const saving = decision === 'keep' ? sync.keepLocal(file, peer, 'saved') :
                sync.resolve(file, peer, 'saved', ['local']);
            const status = sync.status(other, device);
            expect(() => previous('send')).toThrow();
            await expect(sync.keepLocal(file, peer, 'saved')).rejects.toThrow('vault change in progress');
            write.resolve();
            await saving;
            await waitForGuard(peer.scope!);
            expect(status).toBe('waiting');
            connected('send');
            expect(sync.receiptVersion(other)).toBe(version);
            expect(connections.get(sibling)).toHaveLength(1);
            expect(queue.signal.aborted).toBe(false);
            expect(observers).toHaveLength(1);
        } finally { write.resolve(); detach(); }
    });
}

for (const decision of ['keep', 'merge']) {
    test(`${decision} reuses only the waiting review session and resumes after commit`, async () => {
        const file = files[0], peer = records.get(file.id)!.peers[0];
        const opening = nextSession(peer);
        const sync = profile(), detach = sync.attach();
        const write = Promise.withResolvers<void>();
        try {
            const guard = await waitForGuard(peer.scope!);
            const session = await opening;
            session.progress('review');
            holdWrite = write.promise;
            const saving = decision === 'keep' ? sync.keepLocal(file, peer, 'saved') :
                sync.resolve(file, peer, 'saved', ['local']);
            expect(() => guard('apply')).toThrow();
            expect(session.resumed).toBe(0);
            write.resolve();
            await saving;
            expect(session.closed).toBe(false);
            expect(session.resumed).toBe(1);
            expect(sync.status(file, peer)).toBe('syncing');
            guard('send');
            session.progress('confirmed');
            expect(sync.status(file, peer)).toBe('confirmed');
            expect(connections.get(peer.scope!)).toHaveLength(1);
        } finally { write.resolve(); detach(); }
    });
}

test('after resolving one editor, a silent editor retries without interrupting the confirmed session', async () => {
    const [file, other] = files;
    const { peers } = records.get(file.id)!;
    const [reviewer] = peers;
    const late = { ...additional, scope: reviewer.scope, secret: reviewer.secret };
    peers.push(late);
    installed.push(additional);
    records.get(other.id)!.peers = [];
    const opening = Promise.all([nextSession(reviewer), nextSession(late)]);
    const sync = profile();
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        const [first, previous] = await opening;
        first.progress('review');
        clock.advance(55_000);
        const reopening = nextSession(late);
        await sync.resolve(file, reviewer, 'saved', ['local']);
        expect(previous.closed).toBe(true);
        expect(first.resumed).toBe(1);
        first.progress('confirmed');

        // The replacement has its own full opening deadline. The old timer
        // would have fired just five seconds after the merge.
        const silent = await reopening;
        retryDelay.mockReturnValueOnce(3_000);
        clock.advance(59_999);
        expect(silent.closed).toBe(false);
        expect(retryDelay).not.toHaveBeenCalled();
        clock.advance(1);
        expect(silent.closed).toBe(true);
        expect(retryDelay).toHaveBeenCalledWith(1);
        expect(sync.status(file, late)).toBe('waiting');

        // First backoff is three seconds, ending on the next two-second tick.
        const retrying = nextSession(late);
        clock.advance(2_999);
        expect(connections.get(reviewer.scope!)).toHaveLength(3);
        clock.advance(1);
        const retry = await retrying;
        retry.progress('syncing');
        retry.progress('review');
        expect(sync.status(file, late)).toBe('review');
        expect(sync.status(file, reviewer)).toBe('confirmed');
        expect(first.closed).toBe(false);
        expect(connections.get(reviewer.scope!)).toHaveLength(4);
    } finally {
        detach();
    }
});

for (const reason of ['lost', 'stale', 'lock']) {
    test(`a ${reason} review session never receives a resume signal`, async () => {
        const file = files[0], peer = records.get(file.id)!.peers[0];
        const opening = nextSession(peer);
        const sync = profile(), detach = sync.attach();
        const write = Promise.withResolvers<void>();
        try {
            const guard = await waitForGuard(peer.scope!);
            const session = await opening;
            session.progress('review');
            holdWrite = write.promise;
            const saving = sync.resolve(file, peer, reason === 'stale' ? 'old' : 'saved', ['remote']);
            if (reason === 'lost') session.disconnected();
            if (reason === 'lock') invalidate!();
            write.resolve();
            if (reason === 'lost') await saving;
            else await expect(saving).rejects.toThrow('changed');
            expect(session.resumed).toBe(0);
            expect(session.closed).toBe(true);
            expect(() => guard('send')).toThrow();
        } finally { write.resolve(); detach(); }
    });
}

test('a review that cannot open its vault still releases the slot and reconnects', async () => {
    const file = files[0], peer = records.get(file.id)!.peers[0];
    const sync = profile(), detach = sync.attach();
    try {
        await waitForGuard(peer.scope!);
        guards.delete(peer.scope!);
        reviewHost.mockImplementationOnce(() => { throw Error('closed during review'); });
        await expect(sync.resolve(file, peer, 'saved', [])).rejects.toThrow('closed during review');
        await waitForGuard(peer.scope!);
        await sync.keepLocal(file, peer, 'saved');
    } finally { detach(); }
});

test('withdrawal suspends the selected vault before persistence and wakes idle notice delivery', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        await waitForRooms(1);
        const guard = await waitForGuard(await scope(files[0]));
        const sibling = await waitForGuard(await scope(files[1]));
        expect(rooms.size).toBe(1);
        expect(scan).toHaveBeenCalledTimes(1);
        guard('send');
        let commit!: () => void;
        holdWrite = new Promise<void>(resolve => { commit = resolve; });
        const withdrawal = sync.allowCopies(files[0], [device], false);
        expect(() => guard('send')).toThrow();
        expect(() => guard('apply')).toThrow();
        sibling('send');
        commit();
        await withdrawal;
        await waitForRooms(2);
        expect(scan).toHaveBeenCalledTimes(2);
        expect(pending).toHaveLength(1);
        expect(rooms.size).toBe(2);
        sibling('apply');
        expect(() => guard('send')).toThrow();
    } finally { detach(); }
});

test('pausing from a conflict revokes the channel before device lookup and rejects an old pairing', async () => {
    const sync = profile();
    const detach = sync.attach();
    const file = files[0], peer = records.get(file.id)!.peers[0];
    try {
        await waitForRooms(1);
        const guard = await waitForGuard(peer.scope!);
        guard('send');
        const stale = sync.pause(file, { ...peer, secret: nonce() });
        expect(() => guard('send')).toThrow();
        await expect(stale).rejects.toThrow('stale pairing');
        expect(peer.paused).toBeUndefined();
        expect(pending).toHaveLength(0);
        await expect(sync.pause(file, { ...peer, grantId: nonce() })).rejects.toThrow('stale grant');
        expect(peer.paused).toBeUndefined();
        expect(pending).toHaveLength(0);
        await sync.pause(file, peer);
        expect(peer.paused).toBe(true);
        expect(pending).toHaveLength(1);
    } finally { detach(); }
});

test('Relay only changes use the existing provider and preserve the discovery preset', () => {
    const sync = profile();
    const configure = spyOn(sync, 'configure').mockImplementation(() => {});
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    try {
        expect(() => sync.setRelayOnly(true)).toThrow('Hosted relay access required');
        sync.config.network.requestRelay = requestRelay;
        sync.config.discoverySource = 'custom';
        sync.setRelayOnly(false);
        expect(configure).not.toHaveBeenCalled();
        sync.setRelayOnly(true);
        expect(configure).toHaveBeenCalledWith(true, { ...network, requestRelay, relayOnly: true }, 'custom');
        sync.config.network.relayOnly = true;
        sync.setRelayOnly(false);
        expect(configure).toHaveBeenLastCalledWith(true, { ...network, requestRelay, relayOnly: false }, 'custom');
        expect(requestRelay).not.toHaveBeenCalled();
    } finally { configure.mockRestore(); }
});

test('custom TURN settings cannot select a hosted grant or replace a working custom relay', () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        sync.allowTurn(turnInput());
        const previous = sync.turn;
        expect(() => sync.allowTurn({
            ...turnInput(), kind: 'keewebx', expiresAt: Date.now() + 120000
        })).toThrow('custom TURN required');
        expect(sync.turn).toBe(previous);
        expect(previous?.signal.aborted).toBe(false);
    } finally { detach(); }
});

test('policy denial immediately ends pairing, notice listeners and the temporary TURN grant', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        sync.allowTurn(turnInput());
        const grant = sync.turn!;
        const failed = mock(() => {});
        await sync.startDeviceSetup(undefined, {
            current: () => true, invite() {}, compare() {}, paired() {}, retrying() {}, failed
        });
        await waitForRooms(3);
        settings.disableOfflineStorage = true;
        settings.emit('change');
        expect(grant.signal.aborted).toBe(true);
        expect(failed).toHaveBeenCalledWith('interrupted');
        expect(rooms.size).toBe(0);
        browser.dispatchEvent(new Event('online'));
        expect(rooms.size).toBe(0);
        settings.disableOfflineStorage = false;
        settings.emit('change');
        await waitForRooms(1);
        expect(sync.turn).toBeUndefined();
    } finally { detach(); }
});

test('offline cancels both invitation rooms and reconnect starts only authorized listeners', async () => {
    const sync = profile();
    const detach = sync.attach();
    const failed = mock(() => {});
    const events = { current: () => true, invite() {}, compare() {}, paired() {}, retrying() {}, failed };
    try {
        await sync.startDeviceSetup(undefined, events);
        await waitForRooms(3);
        browser.dispatchEvent(new Event('offline'));
        expect(rooms.size).toBe(0);
        expect(failed).toHaveBeenCalledTimes(1);
        browser.dispatchEvent(new Event('online'));
        await waitForRooms(1);
        const next = await sync.startDeviceSetup(undefined, events);
        expect(rooms.size).toBe(3);
        next.stop();
    } finally { detach(); }
});

test('a failed settings save while paused preserves the previously saved addresses', () => {
    storage.getItem.mockImplementation(() => JSON.stringify({ enabled: false, network }));
    storage.setItem.mockImplementation(() => { throw Error('quota'); });
    storage.removeItem.mockClear();
    const sync = profile();
    expect(() => sync.configure(false, { relays: ['wss://new.example.org'], stun: [] })).toThrow('quota');
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(sync.config).toEqual({ enabled: false, network });
});

test('a failed pause write falls back to deletion or reports a tab-only pause', () => {
    storage.setItem.mockImplementation(() => { throw Error('quota'); });
    const cleared = profile();
    storage.removeItem.mockImplementation(() => { storage.getItem.mockImplementation(() => null); });
    cleared.configure(false, network);
    expect(cleared.temporaryPause).toBe(false);
    expect(profile().config.enabled).toBe(false);
    storage.getItem.mockImplementation(() => JSON.stringify({ enabled: true, network }));
    storage.removeItem.mockImplementation(() => { throw Error('denied'); });
    const blocked = profile();
    blocked.configure(false, network);
    expect(blocked.config.enabled).toBe(false);
    expect(blocked.temporaryPause).toBe(true);
    expect(profile().config.enabled).toBe(true);
});

test('legacy grants migrate once after unlock without changing a paused sibling', async () => {
    const active = records.get(files[0].id)!.peers[0];
    const sibling = records.get(files[1].id)!.peers[0];
    sibling.paused = true;
    delete active.scope;
    const vault = await scope(files[0]);
    let generation: string | undefined;
    for (let i = 0; i < 2; i++) {
        guards.clear();
        const detach = profile().attach();
        try {
            await waitForGuard(vault);
            expect(records.get(files[0].id)!.peers[0].scope).toBe(vault);
            expect(active.grantId).toMatch(/^[a-f0-9]{64}$/);
            generation ??= active.grantId;
            expect(active.grantId).toBe(generation);
            expect(sibling.grantId).toBeUndefined();
            expect(guards.has(sibling.scope!)).toBe(false);
        } finally { detach(); }
    }
});

async function waitForObserver(index: number) {
    const deadline = Date.now() + 2000;
    while (observers.length <= index && Date.now() < deadline) await Bun.sleep(5);
    expect(observers).toHaveLength(index + 1);
    return observers[index];
}

test('normal vault peers do not start an outbox observer or publisher', async () => {
    const detach = profile().attach();
    try {
        await waitForRooms(1);
        // The profile listener can be ready while individual vault reads
        // are still pending. Wait for both before asserting no outbox work.
        const deadline = Date.now() + 2000;
        while (guards.size < files.length && Date.now() < deadline) await Bun.sleep(5);
        expect(guards.size).toBe(files.length);
        expect(observers).toHaveLength(0);
        expect(publisher).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('only a configured vault wakes its publisher and stale observers cannot resume after offline or detach', async () => {
    const file = files[0];
    const vault = await scope(file);
    records.set(file.id, {
        peers: [], storageGrants: [{ key: device.key, scope: vault, grantId: nonce() }]
    });
    const sync = profile();
    const detach = sync.attach();
    let last: (typeof observers)[number] | undefined;
    try {
        const first = await waitForObserver(0);
        expect(first.fileId).toBe(file.id);
        expect(first.vaultId).toBe(vault);
        expect(first.signal.aborted).toBe(false);
        expect(publisher).not.toHaveBeenCalled();
        await first.deliver(device.key);
        expect(publisher).toHaveBeenCalledTimes(1);
        const [, id, , link] = publisher.mock.calls[0];
        expect(id).toBe(file.id);
        expect(link.vaultId).toBe(vault);
        expect(link.peer.key).toBe(device.key);
        expect(wakeOutbox).toHaveBeenCalledTimes(1);

        browser.dispatchEvent(new Event('offline'));
        expect(first.signal.aborted).toBe(true);
        expect(link.signal.aborted).toBe(true);
        browser.dispatchEvent(new Event('online'));
        last = await waitForObserver(1);
        expect(last.signal).not.toBe(first.signal);
        expect(last.signal.aborted).toBe(false);
        await expect(first.deliver(device.key)).rejects.toThrow('inactive outbox');
        expect(publisher).toHaveBeenCalledTimes(1);
        expect(wakeOutbox).toHaveBeenCalledTimes(1);
        await last.deliver(device.key);
        expect(publisher).toHaveBeenCalledTimes(2);
        expect(wakeOutbox).toHaveBeenCalledTimes(2);
    } finally { detach(); }

    expect(last.signal.aborted).toBe(true);
    await expect(last.deliver(device.key)).rejects.toThrow('inactive outbox');
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(wakeOutbox).toHaveBeenCalledTimes(2);
});

test('going offline during outbox startup leaves pending work for a future session', async () => {
    const file = files[0];
    records.set(file.id, {
        peers: [], storageGrants: [{ key: device.key, scope: await scope(file), grantId: nonce() }]
    });
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    publisher.mockImplementationOnce(async () => {
        opening.resolve();
        await release.promise;
        return { wake: wakeOutbox };
    });
    const detach = profile().attach();
    try {
        const initial = await waitForObserver(0);
        const pending = initial.deliver(device.key);
        await opening.promise;
        browser.dispatchEvent(new Event('offline'));
        release.resolve();
        await expect(pending).rejects.toThrow('inactive outbox');
        expect(wakeOutbox).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('renaming this browser reaches active catalogs without interrupting transfers or reopening rooms', async () => {
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile(), detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [room, peer] = catalogs;
        ready(room.hooks);
        ready(peer.hooks);
        const catalog = sync.catalogVersion(), receipt = sync.receiptVersion(files[0]);
        sync.renameSelf('  Studio  ');
        expect(storage.setItem).toHaveBeenCalledWith('deviceSync.localName.v1', 'Studio');
        expect(peer.rename).toHaveBeenCalledWith('Studio');
        expect(room.rename).toHaveBeenCalledWith('Studio');
        peer.hooks.closed();
        sync.renameSelf('Work');
        expect(peer.rename).toHaveBeenCalledTimes(1);
        expect(room.rename).toHaveBeenCalledWith('Work');
        expect(room.stop).not.toHaveBeenCalled();
        expect(sync.catalogVersion()).toBe(catalog);
        expect(sync.receiptVersion(files[0])).toBe(receipt);
    } finally { detach(); }
});

test('remote names repaint only when committed on a still-current session', async () => {
    const sync = profile(), detach = sync.attach();
    try {
        const revision = sync.deviceNameVersion;
        await sync.proposed(device, 'Old', () => false);
        expect(saveProposedName).not.toHaveBeenCalled();
        await sync.proposed(device, 'Unchanged', () => true);
        expect(sync.deviceNameVersion).toBe(revision);
        let current = true;
        saveProposedName.mockImplementationOnce(async () => { current = false; return true; });
        await sync.proposed(device, 'Late', () => current);
        expect(sync.deviceNameVersion).toBe(revision);
        saveProposedName.mockResolvedValueOnce(true);
        await sync.proposed(device, 'Updated', () => true);
        expect(sync.deviceNameVersion).toBe(revision + 1);
    } finally { detach(); }
});

test('editing aliases refreshes only names and keeps the catalog and vault receipts current', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const catalog = sync.catalogVersion(), receipt = sync.receiptVersion(files[0]);
        const previous = sync.deviceNameVersion;
        await sync.labelDevice(device, { name: '  Pocket  ' });
        expect(saveDeviceLabel).toHaveBeenCalledWith(device, { name: 'Pocket' }, expect.any(Function));
        expect(sync.deviceNameVersion).toBe(previous + 1);
        await sync.labelDevice(device, { name: '  ' });
        expect(saveDeviceLabel).toHaveBeenCalledWith(device, { name: '' }, expect.any(Function));
        expect(sync.deviceNameVersion).toBe(previous + 2);
        expect(sync.catalogVersion()).toBe(catalog);
        expect(sync.receiptVersion(files[0])).toBe(receipt);
    } finally { detach(); }
});

test('editing the device type does not restart sync and a late write is refused after lock', async () => {
    const sync = profile();
    const detach = sync.attach();
    try {
        const version = sync.catalogVersion();
        const names = sync.deviceNameVersion;
        await sync.labelDevice(device, { kind: 'mobile' });
        expect(sync.catalogVersion()).toBe(version);
        expect(sync.deviceNameVersion).toBe(names);
        expect(saveDeviceLabel).toHaveBeenCalledWith(device, { kind: 'mobile' }, expect.any(Function));
        let release!: () => void;
        holdWrite = new Promise(resolve => { release = resolve; });
        const pending = sync.labelDevice(device, { name: 'Phone' });
        invalidate!();
        release();
        await expect(pending).rejects.toThrow('stale pairing');
        expect(sync.deviceNameVersion).toBe(names);
    } finally { detach(); }
});

test('a saved rename replaces only its pinned offer on both browser and Headless catalogs', async () => {
    streaming = true;
    installed = [{ ...device, roster: true }, { ...additional, roster: true, kind: 'headless' }];
    const file = { ...files[0], name: 'Travel', editSeq: 1 } as FileModel;
    const grants = await Promise.all(installed.map(async peer =>
        ({ key: peer.key, id: await offerId(peer, file.id), sync: true as const })));
    const sync = profile([]);
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        for (const room of catalogs) ready(room.hooks);
        sync.peerSessions.track(file, grants);
        for (const room of catalogs) room.refresh.mockClear();
        file.name = 'Atlas';
        file.editSeq++;
        sync.peerSessions.savedVersion(file);
        sync.peerSessions.savedVersion(file);
        for (const room of catalogs) {
            const id = grants.find(grant => grant.key === room.key)!.id;
            expect(room.withdraw.mock.calls).toEqual([[id]]);
            expect(room.refresh.mock.calls).toEqual([[id]]);
            expect(room.stop).not.toHaveBeenCalled();
            expect(sync.peerSessions.status(room.key)).toBe('online');
        }
    } finally { detach(); }
});

test('legacy discovery upgrades persist once and editing back to two relays survives pause and reload', () => {
    const old = { relays: ['wss://relay.damus.io', 'wss://nos.lol'], stun: ['stun:stun.l.google.com:19302'] };
    let data = JSON.stringify({ enabled: false, network: old });
    const writes: string[] = [];
    storage.getItem.mockImplementation(() => data);
    storage.setItem.mockImplementation((...args: string[]) => { writes.push(data = args[1]); });
    const sync = profile();
    expect(sync.config.enabled).toBe(false);
    expect(sync.config.network.relays).toEqual([...old.relays, 'wss://relay.primal.net']);
    sync.reloadPreferences();
    expect(writes).toHaveLength(1);
    sync.configure(true, old, 'custom');
    sync.configure(false, sync.config.network);
    sync.reloadPreferences();
    expect(sync.config.network).toEqual(old);
    expect(JSON.parse(data).discoverySource).toBe('custom');
    expect(sync.config.enabled).toBe(false);
});

function hidePage(value: boolean) {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
}

test('one fresh proof after a paused receipt, never after a newer read or withdrawal', async () => {
    using clock = deadlineClock();
    streaming = true;
    installed = [{ ...device, kind: 'headless', roster: true }];
    const sync = profile([]);
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const { hooks, refresh, withdraw, stop } = catalogs[0];
        ready(hooks);
        const file = files[0];
        const grants = records.get(file.id)!.copyGrants!;
        const { id } = grants[0];
        const defer = hooks.reading!(id, file)!;
        sync.peerSessions.track(file, grants);
        hidePage(true);
        defer('receipt');
        expect(refresh).not.toHaveBeenCalled();
        hidePage(false);
        sync.peerSessions.savedVersion(file);
        sync.peerSessions.savedVersion(file);
        expect(refresh.mock.calls).toEqual([[id]]);
        const newer = hooks.reading!(id, file)!;
        defer('receipt');
        sync.peerSessions.savedVersion(file);
        sync.peerSessions.closedVault(file);
        newer('receipt');
        sync.peerSessions.savedVersion(file);
        expect(withdraw.mock.calls).toEqual([[id]]);
        expect(refresh.mock.calls).toEqual([[id]]);
        expect(stop).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('a replaced Headless link cannot defer a new read or overwrite its receipt', async () => {
    using clock = deadlineClock();
    streaming = true;
    installed = [{ ...device, kind: 'headless', roster: true }];
    const sync = profile([]);
    const detach = sync.attach();
    try {
        await waitForCatalog();
        const peers = sync.peerSessions;
        const file = files[0];
        const grants = records.get(file.id)!.copyGrants!;
        const { id, key } = grants[0];
        const old = catalogs[0];
        ready(old.hooks);
        const defer = old.hooks.reading!(id, file)!;
        peers.track(file, grants);
        peers.restart(key);
        clock.advance(2000);
        await waitForCatalog(2);

        const live = catalogs[1];
        ready(live.hooks);
        live.hooks.reading!(id, file);
        const head = nonce();
        live.hooks.stored!(file, head);
        defer('request');
        defer('receipt');
        old.hooks.stored!(file, nonce());
        peers.savedVersion(file);
        expect(peers.confirmed(key, file, head)).toBe(true);
        expect(old.withdraw).not.toHaveBeenCalled();
        expect(live.withdraw).not.toHaveBeenCalled();
        expect(live.refresh).not.toHaveBeenCalled();
        expect(live.stop).not.toHaveBeenCalled();
    } finally { detach(); }
});

test('a brief tab switch retains the authenticated node, its backup and other discovery in progress', async () => {
    using clock = deadlineClock();
    streaming = true;
    catalogPath = 'relay';
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile([]);
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [node, other] = catalogs;
        const file = files[0], head = nonce();
        ready(node.hooks);
        node.hooks.stored!(file, head);
        clock.advance(10_000);
        hidePage(true);
        expect(node.pause).toHaveBeenCalledTimes(1);
        expect(other.pause).toHaveBeenCalledTimes(1);
        expect(node.hooks.current()).toBe(false);
        expect(other.hooks.current()).toBe(false);
        clock.advance(4999);
        hidePage(false);
        browser.dispatchEvent(new Event('focus'));
        await Bun.sleep(0);
        expect(node.hooks.current()).toBe(true);
        expect(other.hooks.current()).toBe(true);
        expect(catalogs).toHaveLength(2);
        expect(node.probe).toHaveBeenCalledTimes(1);
        expect(other.probe).not.toHaveBeenCalled();
        expect(sync.peerSessions.confirmed(device.key, file, head)).toBe(true);
        expect(sync.peerSessions.connectionPath(installed[0])).toBe('relay');
        expect(sync.peerSessions.status(additional.key, true)).toBe('discovering');
    } finally { detach(); }
});

for (const reason of ['timeout', 'throttled', 'lock', 'offline', 'pagehide', 'freeze']) {
    test('a parked link is discarded on ' + reason, async () => {
        using clock = deadlineClock();
        const sync = profile([]);
        const detach = sync.attach();
        try {
            await waitForCatalog();
            const first = catalogs[0];
            ready(first.hooks);
            hidePage(true);
            if (reason === 'timeout') clock.advance(5000);
            else if (reason === 'throttled') {
                clock.sleep(5000);
                hidePage(false);
            } else if (reason === 'lock') invalidate!();
            else if (reason === 'freeze') document.dispatchEvent(new Event('freeze'));
            else browser.dispatchEvent(new Event(reason));
            expect(first.stop).toHaveBeenCalledTimes(1);
            expect(first.hooks.current()).toBe(false);
            expect(first.probe).not.toHaveBeenCalled();
            expect(sync.peerSessions.status(device.key)).not.toBe('online');
        } finally { detach(); }
    });
}

test('reloaded peers can hint the last path only until the deadline and never establish presence', async () => {
    using clock = deadlineClock();
    const at = Date.now();
    installed = [{ ...device, lastSeen: at, lastConnection: { path: 'relay', at } },
        { ...additional, lastSeen: at, lastConnection: { path: 'direct', at } }];
    const sync = profile([]);
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        expect(catalogs[0].hooks.recentRelay!()).toBe(true);
        expect(catalogs[1].hooks.recentRelay!()).toBe(false);
        expect(sync.peerSessions.status(device.key)).not.toBe('online');
        expect(sync.peerSessions.connectionPath(installed[0])).toBeUndefined();
        expect(sync.peerSessions.confirmed(device.key, files[0], nonce())).toBe(false);
        clock.advance(5000);
        expect(catalogs[0].hooks.recentRelay!()).toBe(false);
    } finally { detach(); }
});

test('manual refresh awaits each peer without invalidating an independent stored backup', async () => {
    using clock = deadlineClock();
    streaming = true;
    installed = [{ ...device, kind: 'headless' }, additional];
    const sync = profile([]);
    const detach = sync.attach();
    try {
        await waitForCatalog(2);
        const [node, editor] = catalogs;
        const file = files[0], head = nonce();
        ready(node.hooks);
        ready(editor.hooks);
        node.hooks.stored!(file, head);
        const finished = mock(() => {});
        const first = sync.refreshDevices();
        expect(sync.refreshDevices()).toBe(first);
        void first.then(finished);
        expect(editor.probe).toHaveBeenCalledTimes(1);
        expect(node.probe).toHaveBeenCalledTimes(1);
        node.hooks.heartbeat!('ack');
        editor.hooks.heartbeat!('sent');
        await Bun.sleep(0);
        clock.advance(4999);
        expect(finished).not.toHaveBeenCalled();
        clock.advance(1);
        await first;
        expect(finished).toHaveBeenCalledTimes(1);
        expect(sync.peerSessions.unconfirmed(device.key)).toBe(false);
        expect(sync.peerSessions.unconfirmed(additional.key)).toBe(true);
        expect(sync.peerSessions.confirmed(device.key, file, head)).toBe(true);
        expect(sync.peerSessions.confirmed(device.key, file, nonce())).toBe(false);
        editor.hooks.heartbeat!('ack');
        expect(sync.peerSessions.unconfirmed(additional.key)).toBe(false);
        expect(catalogs).toHaveLength(2);
    } finally { detach(); }
});

test('a waiting owner editor can pause without detaching the member backup of that vault', async () => {
    const { MemberBackups } = await import('../member-backups');
    const detached = spyOn(MemberBackups.prototype, 'detach');
    const file = files[0];
    const peer = records.get(file.id)!.peers[0];
    installed = [device, { ...additional, kind: 'headless' }];
    const opening = nextSession(peer);
    const sync = profile([file]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        const editor = await opening;
        await waitForCatalog(2);
        ready(catalogs[1].hooks);
        expect(sync.status(file, device)).toBe('waiting');
        expect(sync.peerSessions.status(device.key)).toBe('disconnected');
        hidePage(true);
        expect(editor.closed).toBe(true);
        clock.advance(1000);
        hidePage(false);
        expect(sync.peerSessions.status(additional.key)).toBe('online');
        expect(catalogs[1].stop).not.toHaveBeenCalled();
        expect(detached).not.toHaveBeenCalledWith(file);
    } finally { detach(); detached.mockRestore(); }
});

test('an offline editor cannot force a confirmed editor of the same vault to rediscover', async () => {
    const file = files[0];
    const { peers } = records.get(file.id)!;
    const [waiting] = peers;
    const other = { ...additional, scope: waiting.scope, secret: waiting.secret };
    peers.push(other);
    installed.push(additional);
    const opening = Promise.all([nextSession(waiting), nextSession(other)]);
    const sync = profile([file]);
    using clock = deadlineClock();
    const detach = sync.attach();
    try {
        const [owner, active] = await opening;
        active.progress('confirmed');
        hidePage(true);
        expect(owner.closed).toBe(true);
        expect(active.closed).toBe(false);
        clock.advance(1000);
        const reconnect = nextSession(waiting);
        hidePage(false);
        await reconnect;
        expect(active.closed).toBe(false);
        expect(sync.status(file, other)).toBe('confirmed');
    } finally { detach(); }
});
