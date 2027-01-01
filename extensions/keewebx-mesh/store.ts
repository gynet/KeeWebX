import { assertNetworkCurrent, beginNetworkExit, changeMembers, createNetworkFromLegacy, finishNetworkExit,
    joinDeviceNetwork, newerClientProfile, newerRoster, readDeviceNetwork, applyOwnerTransfer, verifyTransfer,
    type ClientProfile, type DeviceNetwork, type OwnerTransfer, type MembershipCheckpoint, type SignedMembership } from '@keewebx/mesh';
import { pruneNotificationPeers } from 'app/extension-host/notifications';
import { membershipRecords } from './membership/records';
import type { Replacement } from './pairing-record';
import type { PublishedRoster } from './roster-delivery';
import type { EditorPolicy } from './editor-policy';
import type { LocalAccess } from './autofill-records';
import type { ShareSource } from '@keewebx/sync/catalog';
import { isLocalBackup, isRosterMember, legacyPeer, networkDevices, sameLink } from './device-groups';
import { withdrawnByOwner } from './withdrawal-state';
import { deviceKey, receivedStatusKey, discardLegacyVisibility, revokeUploads, vaultStateKey, type StorageGrant } from './records';
import { notifyReportCommit } from './revisions/report-changes';
import { notifyFileCommit } from 'storage/file-changes';
import { conflictCopies } from './revisions/conflict-copies';
import { Storage } from 'storage';
import { check, generateIdentity, identity, Identity, isDigest, nonce, hash, encode } from '@keewebx/crypto';
import { browserLabel, deviceNames, memberAlias, type DeviceNames, type MemberKind, type MemberLabel } from './member-state';
import { normalizeDeviceName } from '@keewebx/p2p/session';
import { noticeInbox as inbox, type Pair } from '@keewebx/p2p/pairing';
import { watchFileTransaction } from 'storage/file-records';
import { fileTransaction, requestReader, sameBytes, type Operation } from './revisions/transaction';

export interface Peer extends Pair {
    name: string;
    source?: ShareSource;
    // Only for recipient-to-recipient sessions. Bound to one signed policy.
    editor?: string;
    paused?: boolean;
    removed?: boolean;
    awaitingConsent?: boolean;
    scope?: string;
    // Local only. A new authorization can reuse the same pairing and vault
    // secret, but never inherits the previous authorization's in-flight work.
    grantId?: string;
    confirmed?: number;
    head?: string;
    base?: ArrayBuffer;
    pending?: ArrayBuffer;
    conflictBase?: string;
    pendingHead?: string;
    resolved?: { head: string; replaces: string };
}
export interface VaultState {
    editorPolicy?: EditorPolicy;
    // Delivery only. A former recipient must not see a later, wider list.
    editorWithdrawals?: { key: string; admission: string | null; decision: EditorPolicy }[];
    peers: Peer[];
    // Explicit permission to send encrypted history. Pairing, catalog access
    // and live two-way sync never create or imply a storage grant.
    storageGrants?: StorageGrant[];
    // Legacy visibleTo records granted name discovery only. Never migrate them
    // into copy grants, even if both the pairing and root still match.
    // Older copy-only permissions must never silently enable two-way writes.
    copyGrants?: { key: string; id: string; sync?: true }[];
    // Opt-in for this Mesh and vault only. Changing it invalidates in-flight offers.
    historyShare?: { vaultId: string; networkId: string; id: string };
    previous?: ArrayBuffer;
}

async function openCache() {
    const io = Storage.cache.io!;
    await new Promise<void>((resolve, reject) => io.initDb(err => err ? reject(err) : resolve()));
    return io;
}

export async function cacheDb() {
    return (await openCache()).db!;
}

export async function openConflictCopies(fileId: string, vaultId: string, current: () => void) {
    current();
    const db = await cacheDb();
    current();
    return conflictCopies(db, fileId, vaultId, current);
}

type AbortWrite = (error: unknown) => void;
async function transaction<T>(key: IDBValidKey, update?: (value: T, store: IDBObjectStore, abort: AbortWrite) => void): Promise<T> {
    const io = await openCache();
    return new Promise((resolve, reject) => {
        const tx = io.beginTransaction(update ? 'readwrite' : 'readonly');
        const store = tx.objectStore('files');
        const req = store.get(key);
        const abort = watchFileTransaction(tx, () => resolve(req.result), reject);
        if (update) req.onsuccess = () => {
            try { update(req.result, store, abort); }
            catch (error) { abort(error); }
        };
    });
}

// Viewing the catalog setup panel must not create a new device profile.
export async function hasDeviceProfile() {
    return (await transaction(deviceKey())) !== undefined;
}

let activeIdentity: Promise<Identity> | undefined;
export function deviceIdentity() {
    if (!activeIdentity) activeIdentity = (async () => {
        const key = deviceKey();
        if (!await transaction<CryptoKeyPair>(key)) {
            const keys = await generateIdentity();
            await transaction<CryptoKeyPair>(key, (existing, store) => { if (!existing) store.add(keys, key); });
        }
        return identity(await transaction<CryptoKeyPair>(key));
    })().catch(error => { activeIdentity = undefined; throw error; });
    return activeIdentity;
}

export async function state(id: string): Promise<VaultState> {
    return await transaction<VaultState>(vaultStateKey(id)) || { peers: [] };
}
export async function receivedCopyStopped(fileId: string, source: ShareSource) {
    const marker = await transaction<boolean | undefined>(receivedStatusKey(fileId, source));
    // Earlier clients did not maintain a separate picker index.
    if (marker === undefined) return withdrawnByOwner(source, await state(fileId));
    check(typeof marker === 'boolean', 'invalid copy status');
    return marker;
}
export async function saved(id: string) {
    const bytes = await transaction<ArrayBuffer>(id);
    check(bytes instanceof ArrayBuffer && bytes.byteLength, 'not saved');
    return bytes;
}
type VaultEdit = (record: VaultState, store: IDBObjectStore, read: Operation<void>['read']) => void;

export async function update(id: string, edit: VaultEdit, expected?: ArrayBuffer, next?: ArrayBuffer,
    validate: () => void = () => {}, change: 'update' | 'enqueue' = 'update') {
    // Take ownership before opening IndexedDB. Callers may reuse or transfer
    // their buffers as soon as this operation returns its promise.
    check(!next || expected, 'missing baseline');
    const baseline = expected?.slice(0);
    const replacement = next?.slice(0);
    const key = vaultStateKey(id);
    await fileTransaction<void>(await cacheDb(), id, 'readwrite', validate, ({ store, read, finish }) => {
        const current = baseline && store.get(id);
        read(store.get(key), (record: VaultState = { peers: [] }) => {
            if (baseline) check(sameBytes(current?.result, baseline), 'changed on disk');
            discardLegacyVisibility(record);
            edit(record, store, read);
            // Retrying an identical save must not evict the last distinct copy.
            if (replacement && baseline && !sameBytes(replacement, baseline)) {
                record.previous = baseline;
                store.put(replacement, id);
                notifyFileCommit(store, id, 'primary');
            }
            if (record.editorPolicy || record.peers.length || record.copyGrants?.length || record.storageGrants?.length || record.previous) {
                store.put(record, key);
            } else {
                store.delete(key);
            }
            notifyReportCommit(store, id, change);
            finish(undefined);
        });
    });
}

export interface Device extends Pair, DeviceNames {
    lastSeen?: number;
    /** Local UI and reconnect hint only. Never part of an invitation or roster. */
    lastConnection?: import('./connection-cache').PathHint;
    /** Verified signed metadata, received directly or through a current member. Never use it as a roster, permission or presence signal. */
    reportedProfile?: ClientProfile;
    profileRelay?: { roster: string; signature: string };
    reportedVersion?: string;
    reportedMeshVersion?: string;
    /** Display hint from this peer only. Never a device role or a local override. */
    reportedForm?: 'mobile' | 'tablet' | 'desktop';
    admission?: string;
    /** A Headless node or a browser with an optional local display label. */
    kind?: MemberKind;
}
const devicesKey = ['device-sync-devices', 1];
function validateDeviceList(list: Device[]) {
    check(Array.isArray(list) && list.every(device => device && typeof device.key === 'string' &&
        typeof device.secret === 'string' && typeof device.name === 'string') &&
        new Set(list.map(device => device.key)).size === list.length, 'invalid device list');
}

// Read the roster in the same transaction as the grants. A different tab
// may have removed or replaced a device since the user saw the selection.
export function assertDeviceLinks(store: IDBObjectStore, read: Operation<void>['read'], members: readonly Device[],
    binding: 'pair' | 'membership' | 'roster' = 'pair') {
    read(store.get(devicesKey), (list: Device[]) => {
        validateDeviceList(list);
        if (binding === 'roster') check(list.filter(isRosterMember).length === members.length, 'stale roster');
        const pairs = new Map(list.map(device => [device.key, device]));
        for (const device of members) {
            const paired = pairs.get(device.key);
            check(paired && paired.secret === device.secret, 'stale pairing');
            if (binding !== 'pair') check(isRosterMember(paired) && sameLink(paired, device) &&
                (paired.kind === 'headless') === (device.kind === 'headless'), 'stale membership');
        }
    });
}

// Check the forwarding link, signed list and each original admission again in
// one transaction. Gossip can update existing rows but cannot introduce peers.
export async function commitPeerProfiles(peer: Device, signature: string, updates: readonly ClientProfile[],
    current: () => boolean, proofs?: ReadonlyMap<string, string>) {
    if (!current() || !updates.length) return false;
    let changed = false;
    await transaction<Device[]>(devicesKey, (devices = [], store, abort) => {
        validateDeviceList(devices);
        const membership = store.get(membershipKey);
        const read = requestReader(() => check(current(), 'stale profile session'), abort);
        read(store.get(publishedKey), (snapshot?: StoredRoster) => {
            const network = readDeviceNetwork(membership.result);
            if (network.phase !== 'joined' || network.networkId !== peer.networkId || network.ownerKey !== peer.ownerKey ||
                snapshot?.roster.signature !== signature ||
                (network.role === 'owner' && network.revision !== snapshot.roster.version) ||
                !devices.some(row => isRosterMember(row) && sameLink(row, peer))) return;
            for (const profile of updates) {
                const device = devices.find(d => d.key === profile.clientKey);
                if (!device || !isRosterMember(device) || device.networkId !== profile.networkId ||
                    device.ownerKey !== profile.ownerKey || (device.admission ?? null) !== profile.admission ||
                    (device.kind === 'headless') !== (profile.clientType === 'headless')) continue;
                const proof = proofs?.get(profile.clientKey);
                const newer = newerClientProfile(device.reportedProfile, profile);
                if (!newer && !(proof && profile.revision === device.reportedProfile?.revision &&
                    device.profileRelay?.roster !== signature)) continue;
                device.reportedProfile = profile;
                if (proof) device.profileRelay = { roster: signature, signature: proof };
                else delete device.profileRelay;
                changed = true;
            }
            if (changed) store.put(devices, devicesKey);
        });
    });
    return changed;
}

const localProfileKey = ['device-sync-client-profile', 1];

export function readLocalProfile() {
    return transaction<ClientProfile | undefined>(localProfileKey);
}

// Signing happens outside IndexedDB. Two tabs must never publish different
// profiles at the same revision or finish a write after leaving the network.
export async function commitLocalProfile(before: ClientProfile | undefined, next: ClientProfile,
    rosterSignature: string, current: () => boolean) {
    let committed = false;
    await transaction<ClientProfile | undefined>(localProfileKey, (previous, store, abort) => {
        if (previous?.signature !== before?.signature) return;
        const read = requestReader(() => check(current(), 'stale client session'), abort);
        const membership = store.get(membershipKey);
        read(store.get(publishedKey), (snapshot?: StoredRoster) => {
            const network = readDeviceNetwork(membership.result);
            if (network.phase !== 'joined' || network.ownerKey !== next.ownerKey ||
                network.networkId !== next.networkId || snapshot?.roster.signature !== rosterSignature) return;
            store.put(next, localProfileKey);
            committed = true;
        });
    });
    return committed;
}

const membershipKey = ['device-sync-membership', 1];

const joinRequestsKey = ['device-sync-join-requests', 1];

// Invitations are a separate queue. Its only transition into the device list
// is an atomic insert alongside a decision for the exact same directory.
export async function joinTransaction<T>(current: () => boolean,
    edit: (directory: DeviceDirectory, records: unknown, install: (device: Device) => void) =>
        { result: T; records?: unknown[] }) {
    let result!: T;
    await transaction<Device[]>(devicesKey, (devices = [], store, abort) => {
        validateDeviceList(devices);
        const read = requestReader(() => check(current(), 'stale request'), abort);
        const membership = store.get(membershipKey);
        read(store.get(joinRequestsKey), records => {
            const network = directoryNetwork(membership.result, devices);
            let installed = false;
            const change = edit({ network, devices }, records, device => {
                check(!installed && device.roster && device.networkId && device.ownerKey &&
                    !devices.some(peer => peer.key === device.key || peer.secret === device.secret), 'duplicate device');
                if (network.phase === 'detached') {
                    check(!devices.length && device.key === device.ownerKey && !device.admission, 'invalid owner');
                    store.put(joinDeviceNetwork(network, device.networkId, device.key, 'member'), membershipKey);
                } else {
                    check(network.role === 'owner' && network.networkId === device.networkId &&
                        network.ownerKey === device.ownerKey && device.key !== network.ownerKey &&
                        isDigest(device.admission) && networkDevices(devices).length < 64, 'invalid admission');
                    requireDeviceKey(store, read, device.networkId, device.ownerKey, device.key);
                    store.put(changeMembers(network, device.ownerKey), membershipKey);
                }
                store.put([...devices, device], devicesKey);
                store.delete(removalRange(device.key));
                installed = true;
            });
            if (change.records) {
                if (change.records.length) store.put(change.records, joinRequestsKey);
                else store.delete(joinRequestsKey);
            }
            result = change.result;
        });
    });
    return result;
}

export interface DeviceDirectory {
    network: DeviceNetwork;
    devices: Device[];
    rosterVersion?: number;
    pendingOwnership?: string;
}

function sameDirectory(list: readonly Device[], expected: readonly Device[]) {
    return list.length === expected.length && list.every((peer, index) =>
        peer.key === expected[index].key && peer.secret === expected[index].secret &&
        peer.admission === expected[index].admission && peer.networkId === expected[index].networkId &&
        peer.ownerKey === expected[index].ownerKey && peer.roster === expected[index].roster &&
        isLocalBackup(peer) === isLocalBackup(expected[index]));
}

function directoryNetwork(value: unknown, list: Device[]) {
    const network = readDeviceNetwork(value);
    if (value === undefined || network.role === 'legacy') check(list.every(legacyPeer), 'missing membership');
    if (value !== undefined) check(!list.length || network.phase === 'joined', 'inconsistent membership');
    return network;
}

// Read only the committed network marker. Never adopt a legacy profile or
// load credentials, paired peers or vault records when checking a dependency.
export async function hasMeshMembership() {
    const network = readDeviceNetwork(await transaction(membershipKey));
    return network.phase === 'joined' && network.role !== 'legacy';
}

// Listing extensions must not adopt a pre-Mesh directory, create an identity
// or expose peer names and secrets to the host.
export async function hasLegacyLinks() {
    const io = await openCache();
    return new Promise<boolean>((resolve, reject) => {
        const tx = io.beginTransaction('readonly');
        const store = tx.objectStore('files');
        let found = false;
        const abort = watchFileTransaction(tx, () => resolve(found), reject);
        const read = requestReader(() => {}, abort);
        read(store.get(membershipKey), value => {
            if (value !== undefined && readDeviceNetwork(value).role !== 'legacy') return;
            read(store.get(devicesKey), (list: Device[] = []) => {
                validateDeviceList(list);
                found = list.length > 0 && list.every(legacyPeer);
            });
        });
    });
}

// Read the profile and the roster on one IndexedDB snapshot. Older clients
// stored only the roster. Adopt that set once without modifying its grants.
export async function deviceDirectory({ includeRosterVersion = false } = {}): Promise<DeviceDirectory> {
    let directory!: DeviceDirectory;
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        validateDeviceList(list);
        const read = requestReader(() => {}, abort);
        read(store.get(membershipKey), value => {
            let network = directoryNetwork(value, list);
            if (value === undefined && list.length) {
                network = joinDeviceNetwork(network, nonce());
                store.put(network, membershipKey);
            }
            directory = { network, devices: list };
            if (includeRosterVersion && network.phase === 'joined' && network.ownerKey) {
                read(store.get(publishedKey), (snapshot?: StoredRoster) => {
                    const roster = snapshot?.roster;
                    if (roster && roster.networkId === network.networkId && roster.ownerKey === network.ownerKey &&
                        Number.isSafeInteger(roster.version) && roster.version > 0 &&
                        (network.role !== 'owner' || roster.version === network.revision)) {
                        directory.rosterVersion = roster.version;
                        if (network.role === 'member' && snapshot && (snapshot.pendingOffer || snapshot.awaitingReceipt)) {
                            directory.pendingOwnership = network.ownerKey;
                        }
                    }
                });
            }
        });
    });
    return directory;
}

const publishedKey = ['device-sync-roster', 1];

export function canCreateMeshWithBackup({ network, devices }: DeviceDirectory) {
    return network.phase === 'joined' && network.role === 'legacy' && devices.length === 1 &&
        isLocalBackup(devices[0]);
}

// A pre-roster Headless node can only back up its original browser. Keep its
// existing link and grants intact. Only newly admitted devices join the roster.
export async function createMeshWithBackup(directory: DeviceDirectory, current: () => boolean) {
    check(current() && canCreateMeshWithBackup(directory), 'legacy Headless pairing required');
    const keys = await transaction<CryptoKeyPair | undefined>(deviceKey());
    check(keys, 'existing identity required');
    const me = await identity(keys);
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        validateDeviceList(list);
        check(sameDirectory(list, directory.devices), 'members changed');
        const read = requestReader(() => check(current(), 'stale session'), abort);
        const profile = store.get(deviceKey());
        const published = store.get(publishedKey);
        read(store.get(membershipKey), value => {
            const network = directoryNetwork(value, list);
            assertNetworkCurrent(directory.network, network);
            check(profile.result && published.result === undefined && canCreateMeshWithBackup({ network, devices: list }) &&
                list[0].key !== me.publicKey && isDigest(list[0].secret), 'incompatible pairing');
            store.put(createNetworkFromLegacy(network, nonce(), me.publicKey), membershipKey);
        });
    });
}

export async function createDeviceNetwork(current: () => boolean) {
    const me = await deviceIdentity();
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        check(!list.length, 'already paired');
        const read = requestReader(() => check(current(), 'stale session'), abort);
        read(store.get(membershipKey), value => {
            const network = readDeviceNetwork(value);
            check(network.phase === 'detached', 'already joined');
            store.delete(joinRequestsKey);
            store.put(joinDeviceNetwork(network, nonce(), me.publicKey, 'owner'), membershipKey);
        });
    });
}

export interface CommittedTransfer {
    transfer: OwnerTransfer;
    /** Only the issuing device can finish delivering its own introductions. */
    prior?: PublishedRoster;
}
export interface StoredRoster extends PublishedRoster {
    transfers?: CommittedTransfer[];
    awaitingReceipt?: string;
    pendingOffer?: { id: string; peerKey: string; expiresAt: number };
}

export function assertEditorRoster(store: IDBObjectStore, read: Operation<void>['read'], roster: StoredRoster['roster']) {
    read(store.get(publishedKey), (snapshot?: StoredRoster) => {
        check(snapshot?.roster.signature === roster.signature, 'stale editor roster');
    });
}

export async function storedRoster() {
    return transaction<StoredRoster | undefined>(publishedKey);
}

// A sole owner may pair a restricted browser before creating a device roster.
// Read the existing identity without creating keys or adopting a legacy profile.
export async function readAutofillDirectory(current: () => void) {
    const db = await cacheDb();
    const profile = await fileTransaction<{ keys: CryptoKeyPair; roster?: StoredRoster['roster'];
        network: DeviceNetwork; devices: Device[] }>(db, deviceKey(), 'readonly', current, ({ store, read, finish }) => {
        const membership = store.get(membershipKey);
        const snapshot = store.get(publishedKey);
        const keys = store.get(deviceKey());
        read(store.get(devicesKey), (devices: Device[] = []) => {
            validateDeviceList(devices);
            const network = directoryNetwork(membership.result, devices);
            const published: StoredRoster | undefined = snapshot.result;
            check(keys.result && !published?.pendingOffer && !published?.awaitingReceipt &&
                (published?.roster || (network.role === 'owner' && !networkDevices(devices).length)),
                'Connect profile unavailable');
            finish({ network, devices, keys: keys.result, roster: published?.roster });
        });
    });
    const { keys, ...directory } = profile;
    const me = await identity(keys);
    current();
    return { ...directory, me };
}

export interface ConnectSnapshot {
    network: DeviceNetwork;
    devices: Device[];
    roster: StoredRoster['roster'];
    identity: Identity;
    record: VaultState;
    head?: { checkpoint: MembershipCheckpoint; list: SignedMembership };
}

// Read the committed authority in one transaction anchored to the selected
// file. Unlike normal setup, Connect cannot create a device key, adopt a legacy
// directory, publish a roster or write a credential to the profile.
export async function readConnectSnapshot(db: IDBDatabase, id: string, source: ShareSource | undefined,
    current: () => void): Promise<ConnectSnapshot> {
    const membership = membershipRecords(id);
    const snapshot = await fileTransaction<Omit<ConnectSnapshot, 'identity'> & { keys: CryptoKeyPair }>(
        db, id, 'readonly', current, ({ store, read, finish }) => {
            const network = store.get(membershipKey);
            const roster = store.get(publishedKey);
            const keys = store.get(deviceKey());
            const record = store.get(vaultStateKey(id));
            const head = store.get(membership.head);
            const withdrawn = store.getKey(membership.withdrawn);
            const stopped = source && store.get(receivedStatusKey(id, source));
            read(store.get(devicesKey), (list: Device[] = []) => {
                validateDeviceList(list);
                const snapshot: StoredRoster | undefined = roster.result;
                check(snapshot?.roster && !snapshot.pendingOffer && !snapshot.awaitingReceipt &&
                    keys.result && withdrawn.result === undefined &&
                    (stopped?.result === undefined || stopped.result === false), 'Connect profile unavailable');
                finish({ network: directoryNetwork(network.result, list), devices: list, roster: snapshot.roster,
                    keys: keys.result, record: record.result ?? { peers: [] }, head: head.result });
            });
        });
    const { keys, ...profile } = snapshot;
    const local = await identity(keys);
    current();
    return { ...profile, identity: local };
}

/** Record consent before sending it. Recovery on a new link can either
 * replay the committed handoff or withdraw the original offer atomically.
 * A timeout alone cannot decide which of the two happened. */
export async function updatePendingOffer(directory: DeviceDirectory, snapshot: StoredRoster, peer: Device,
    id: string, action: 'record' | 'withdraw', current: () => boolean, expiresAt?: number) {
    check(isDigest(id), 'invalid offer');
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        const membership = store.get(membershipKey);
        const read = requestReader(() => check(current(), 'stale session'), abort);
        read(store.get(publishedKey), (saved?: StoredRoster) => {
            const network = readDeviceNetwork(membership.result);
            assertNetworkCurrent(directory.network, network);
            check(network.phase === 'joined' && saved && saved.roster.signature === snapshot.roster.signature &&
                saved.roster.ownerKey === network.ownerKey && sameDirectory(list, directory.devices) &&
                list.some(device => device.key === peer.key && device.secret === peer.secret) &&
                (network.role === 'owner' || peer.key === network.ownerKey), 'stale offer');
            const pending = saved.pendingOffer;
            if (action === 'withdraw') {
                if (pending?.id !== id || pending.peerKey !== peer.key) return;
                delete saved.pendingOffer;
            } else {
                if (pending?.id === id && pending.peerKey === peer.key) return;
                check(!saved.awaitingReceipt && (!pending || (network.role === 'owner' && pending.expiresAt <= Date.now())) &&
                    pending?.id === snapshot.pendingOffer?.id, 'another offer is pending');
                check(expiresAt !== undefined && Number.isSafeInteger(expiresAt), 'missing deadline');
                saved.pendingOffer = { id, peerKey: peer.key, expiresAt };
            }
            store.put(saved, publishedKey);
        });
    });
}

/** Only the selected successor can acknowledge its durable installation.
 * This receipt clears the outbox. It never changes either device's role. */
export async function acknowledgeOwnership(peer: Device, id: string, current: () => boolean) {
    let acknowledged = false;
    await transaction<StoredRoster | undefined>(publishedKey, (stored, store, abort) => {
        if (!stored || stored.awaitingReceipt !== id || stored.roster.ownerKey !== peer.key) return;
        const read = requestReader(() => check(current(), 'stale session'), abort);
        read(store.get(devicesKey), (list: Device[]) => {
            check(list.some(device => device.key === peer.key && device.secret === peer.secret), 'stale pairing');
            delete stored.awaitingReceipt;
            store.put(stored, publishedKey);
            acknowledged = true;
        });
    });
    return acknowledged;
}

// Combine only inside the write transaction. A roster may not import a
// local backup as a member, even before its private introduction arrives.
function retainLocalBackups(list: Device[], members: Device[], roster: PublishedRoster['roster']) {
    const backups = list.filter(isLocalBackup);
    for (const backup of backups) {
        check(backup.key !== roster.ownerKey && !roster.members.some(member => member.key === backup.key) &&
            !members.some(peer => peer.key === backup.key || peer.secret === backup.secret), 'local backup conflict');
    }
    const updated = [...members, ...backups];
    validateDeviceList(updated);
    return updated;
}

// Restricted client routes are pinned to one network authority. Never migrate
// these credentials across dissolution or an ownership handoff.
export const autofillNamespace = 'device-sync-connect-v1';
export const localAutofillKey = (networkId: string, ownerKey: string, local: string) =>
    [autofillNamespace, networkId, ownerKey, local, 'self'];

// Both admissions use the same read/write transaction scope. Whichever
// commits first prevents the other from assigning a second role to its key.
function requireDeviceKey(store: IDBObjectStore, read: Operation<void>['read'],
    networkId: string, ownerKey: string, key: string) {
    read(store.get(localAutofillKey(networkId, ownerKey, ownerKey)), (access?: LocalAccess) => {
        check(!access?.clients.some(({ member }) => member.clientKey === key), 'Restricted Connect browser');
    });
}

// Signing delivery packets can outlive a pairing, an exit or a transfer.
// Recheck the committed directory before publishing any new permissions.
export async function storeAutofillAccess(key: string[], peers: readonly Device[], next: LocalAccess, current: () => void) {
    const [, networkId, ownerKey, local] = key;
    check(key.length === 5 && key[0] === autofillNamespace && key[4] === 'self', 'Invalid Connect profile');
    await transaction<LocalAccess | undefined>(key, (before, store, abort) => {
        const read = requestReader(current, abort);
        check((before?.revision ?? 0) + 1 === next.revision, 'Stale Connect permissions');
        const membership = store.get(membershipKey);
        const snapshot = store.get(publishedKey);
        read(store.get(devicesKey), (devices: Device[] = []) => {
            validateDeviceList(devices);
            const network = directoryNetwork(membership.result, devices);
            const published: StoredRoster | undefined = snapshot.result;
            const roster = published?.roster;
            const owner = local === ownerKey;
            check(network.phase === 'joined' && network.networkId === networkId && network.ownerKey === ownerKey &&
                network.role === (owner ? 'owner' : 'member') && (owner || !next.clients.length) &&
                !published?.pendingOffer && !published?.awaitingReceipt, 'Stale Connect network');
            for (const { member } of next.clients) {
                check(member.networkId === networkId && member.ownerKey === ownerKey && member.clientKey !== ownerKey &&
                    !devices.some(d => d.key === member.clientKey) && !roster?.members.some(d => d.key === member.clientKey),
                    'Dedicated Connect key required');
            }
            check(roster ? roster.networkId === networkId && roster.ownerKey === ownerKey &&
                (owner ? roster.version === network.revision : roster.members.some(d => d.key === local && d.kind !== 'headless')) :
                owner && !networkDevices(devices).length, 'Stale Connect roster');
            check(peers.every(peer => devices.some(d => sameLink(d, peer) && isRosterMember(d) && d.kind !== 'headless')),
                'Stale Connect provider');
            store.put(next, key);
        });
    });
}

function clearAutofillRecords(store: IDBObjectStore) {
    store.delete(IDBKeyRange.bound([autofillNamespace], [autofillNamespace, []], false, true));
}

function forgetNotificationsOnCommit(store: IDBObjectStore, networkId: string) {
    store.transaction.addEventListener('complete', () => {
        void pruneNotificationPeers(networkId, []).catch(() => {});
    }, { once: true });
}

interface PendingExit {
    retiring: Device[];
    removedByOwner?: true;
}

// A removed member must be able to review and back up unsynced copies.
// Stop all discovery immediately, retaining grants and pending edits until
// the user has reviewed the local vaults and cleanup has actually committed.
function stageExit(store: IDBObjectStore, network: DeviceNetwork, retiring: Device[], removedByOwner = false) {
    check(network.phase === 'joined' && (!removedByOwner || network.role === 'member'), 'invalid exit');
    const leaving = beginNetworkExit(network);
    forgetNotificationsOnCommit(store, network.networkId);
    store.delete(localProfileKey);
    clearAutofillRecords(store);
    store.delete(joinRequestsKey);
    store.put({ ...leaving, retiring, ...(removedByOwner && { removedByOwner: true }) }, membershipKey);
    store.put([], devicesKey);
    return leaving;
}

// Signature checks and ticket generation happen outside IndexedDB. Recheck the
// exact local generation and last signed revision inside the committing write.
export async function storeRoster(directory: DeviceDirectory, previous: PublishedRoster | undefined,
    snapshot: PublishedRoster, current: () => boolean, replacement?: { devices: Device[]; removed: boolean }) {
    let saved = false;
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        const network = store.get(membershipKey);
        const read = requestReader(() => check(current(), 'stale session'), abort);
        read(store.get(publishedKey), value => {
            const membership = readDeviceNetwork(network.result);
            assertNetworkCurrent(directory.network, membership);
            check(membership.phase === 'joined' && membership.networkId === snapshot.roster.networkId &&
                membership.ownerKey === snapshot.roster.ownerKey, 'wrong network');
            if (value?.roster.signature !== previous?.roster.signature) return;
            if (replacement) {
                check(membership.role === 'member', 'owner controls membership');
                if (!sameDirectory(list, directory.devices)) return;
                // A private introduction may complete a public snapshot of
                // the same revision, but it cannot revoke a member twice.
                const newer = newerRoster(value?.roster, snapshot.roster);
                if (!newer && (replacement.removed || value?.roster.signature !== snapshot.roster.signature)) return;
                if (replacement.removed) {
                    stageExit(store, membership, list, true);
                } else {
                    const members = replacement.devices.map(next => {
                        const old = list.find(item => item.key === next.key && item.secret === next.secret);
                        return old ?? next;
                    });
                    const updated = retainLocalBackups(list, members, snapshot.roster);
                    const revoked = list.filter(peer => !updated.some(next => next.key === peer.key && next.secret === peer.secret));
                    check(updated.some(peer => peer.key === membership.ownerKey) &&
                        !revoked.some(peer => peer.key === membership.ownerKey), 'missing owner');
                    if (!newer && revoked.length) return;
                    for (const peer of revoked) store.delete(removalRange(peer.key));
                    revokeGroupGrants(store, new Set(revoked.map(peer => peer.key)), current, abort);
                    store.put(updated, devicesKey);
                }
            } else {
                check(membership.role === 'owner' && snapshot.roster.version === membership.revision, 'stale owner');
            }
            store.put({ ...snapshot, ...(value?.transfers && { transfers: value.transfers }),
                ...(value?.pendingOffer && value.roster.signature === snapshot.roster.signature &&
                    { pendingOffer: value.pendingOffer }),
                ...(value?.awaitingReceipt && { awaitingReceipt: value.awaitingReceipt }) }, publishedKey);
            saved = true;
        });
    });
    return saved;
}

/** A role change is one directory transaction. In particular, a signature
 * held in memory cannot be forwarded until demotion has committed to disk. */
export async function commitOwnership(directory: DeviceDirectory, previous: StoredRoster | undefined,
    localKey: string, value: OwnerTransfer, current: () => boolean, introductions?: { key: string; secret: string }[]) {
    const { network, devices } = directory;
    check(network.phase === 'joined' && network.ownerKey, 'missing network owner');
    const transfer = await verifyTransfer(value, { networkId: network.networkId, ownerKey: network.ownerKey },
        previous?.roster);
    const { next, offer } = transfer;
    const issuing = network.role === 'owner';
    const takingOver = localKey === next.ownerKey;
    check(issuing === (network.ownerKey === localKey), 'invalid owner');
    if (issuing || takingOver) {
        check(previous?.roster.signature === offer.previousSignature &&
            (!issuing || network.revision === offer.previousVersion), 'stale transfer');
    }
    const members = networkDevices(devices);
    const result = applyOwnerTransfer(localKey, members, previous?.roster, transfer, introductions);
    if (!result) return;
    const revoked = members.filter(old => !result.devices.some(item => item.key === old.key && item.secret === old.secret));
    let committed = false;
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        const membership = store.get(membershipKey);
        const read = requestReader(() => check(current(), 'stale transfer'), abort);
        read(store.get(publishedKey), (saved?: StoredRoster) => {
            assertNetworkCurrent(network, readDeviceNetwork(membership.result));
            check(saved?.roster.signature === previous?.roster.signature && sameDirectory(list, devices), 'members changed');
            if (issuing || takingOver) {
                check(saved?.pendingOffer?.id === offer.id && saved.pendingOffer.peerKey ===
                    (issuing ? offer.to : offer.from), 'offer no longer pending');
            }
            // The successor cannot reissue introductions between inherited members.
            // Keep the old cursor until the former owner supplies every missing link.
            // The directory excludes self, the roster excludes the owner.
            if (!result.removed && result.devices.length !== next.members.length) return;
            committed = true;
            if (result.removed) {
                stageExit(store, network, list, true);
                return;
            }
            const transferred: Device[] = result.devices.map(peer => {
                const old = list.find(item => item.key === peer.key && item.secret === peer.secret);
                // Aliases, heartbeats and edits to display labels may have
                // arrived during verification. Read them from the write snapshot.
                if (old) {
                    const retained = { ...old, ownerKey: next.ownerKey };
                    delete retained.reportedProfile;
                    delete retained.profileRelay;
                    if (peer.admission) retained.admission = peer.admission;
                    else delete retained.admission;
                    return retained;
                }
                return { ...peer, ...deviceNames('', peer.proposedName) };
            });
            const updated = retainLocalBackups(list, transferred, next);
            if (revoked.length) {
                for (const peer of revoked) store.delete(removalRange(peer.key));
                revokeGroupGrants(store, new Set(revoked.map(peer => peer.key)), current, abort);
            }
            const change: CommittedTransfer = { transfer };
            if (issuing && saved) {
                change.prior = { roster: saved.roster, tickets: saved.tickets, inherited: saved.inherited };
            }
            const snapshot: StoredRoster = {
                roster: next, tickets: [], transfers: [...(saved?.transfers ?? []), change],
                ...(issuing && { awaitingReceipt: offer.id }),
                ...(takingOver && { inherited: next.members.map(member => member.admission) })
            };
            clearAutofillRecords(store);
            forgetNotificationsOnCommit(store, network.networkId);
            store.delete(localProfileKey);
            store.put(readDeviceNetwork({ ...network, role: takingOver ? 'owner' : 'member', ownerKey: next.ownerKey,
                revision: Math.max(network.revision + 1, next.version) }), membershipKey);
            store.put(updated, devicesKey);
            store.delete(joinRequestsKey);
            store.put(snapshot, publishedKey);
        });
    });
    if (committed) return { revoked: revoked.map(peer => peer.key), removed: result.removed };
}

// Quarantine the old roster. A reload can resume the same exit but cannot
// start discovery, join another network or grant access.
export async function beginLeave(directory: DeviceDirectory, current: () => boolean) {
    let pending!: DeviceNetwork;
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        const read = requestReader(() => check(current(), 'exit cancelled'), abort);
        // Once evicted there is no connection left to deliver a receipt.
        // Review and cleanup must still be possible for that former member.
        if (directory.network.phase === 'joined') {
            read(store.get(publishedKey), (snapshot?: StoredRoster) => {
                check(!snapshot?.awaitingReceipt && !(directory.network.role === 'member' && snapshot?.pendingOffer),
                    'ownership transfer pending');
            });
        }
        read(store.get(membershipKey), value => {
            const network = readDeviceNetwork(value);
            assertNetworkCurrent(directory.network, network);
            validateDeviceList(list);
            check(sameDirectory(list, directory.devices), 'members changed');
            pending = network.phase === 'leaving' ? network : stageExit(store, network, list);
        });
    });
    return pending;
}

// Forget the old network and queue its disconnect notices in one commit.
// No KDBX, history, conflict bytes or recent-file entries are deleted here.
export async function finishLeave(pending: DeviceNetwork, current: () => boolean) {
    const stored = await transaction<PendingExit>(membershipKey);
    assertNetworkCurrent(pending, readDeviceNetwork(stored));
    validateDeviceList(stored.retiring);
    // Only the owner publishes membership changes. An eviction is already
    // known to the owner. Legacy pairings still disconnect individually.
    const retained = pending.role === 'legacy' ? [] : stored.retiring.filter(isLocalBackup);
    const retiring = networkDevices(stored.retiring);
    const recipients = pending.role === 'member' ?
        retiring.filter(peer => peer.key === pending.ownerKey) : retiring;
    check(pending.role !== 'member' || recipients.length === 1, 'missing owner');
    const notices = await Promise.all((stored.removedByOwner ? [] : recipients).map(async peer => ({
        key: peer.key, address: await inbox(peer, peer.key)
    })));
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        const guard = () => check(current(), 'exit cancelled');
        const read = requestReader(guard, abort);
        read(store.get(membershipKey), value => {
            assertNetworkCurrent(pending, readDeviceNetwork(value));
            check(!list.length && value.removedByOwner === stored.removedByOwner &&
                sameDirectory(value.retiring, stored.retiring), 'members changed');
            // Network departure supersedes pending scoped withdrawals.
            for (const peer of pending.role === 'legacy' ? stored.retiring : retiring) {
                store.delete(removalRange(peer.key));
                store.delete(withdrawalKey(peer.key));
            }
            for (const { key, address } of notices) {
                enqueue(store, key, '', address);
            }
            visitVaults(store, current, abort, (record, id, cursor) => {
                discardLegacyVisibility(record);
                const keep = (grant: { key: string }) => retained.some(backup => backup.key === grant.key);
                const targets = [...record.peers, ...(record.storageGrants ?? [])];
                for (const { key } of targets.filter(grant => !keep(grant))) revokeUploads(store, id, record, key);
                delete record.historyShare;
                delete record.editorPolicy;
                delete record.editorWithdrawals;
                record.peers = record.peers.filter(peer => keep(peer) || retainLocalBranch(store, id, peer));
                notifyReportCommit(store, id);
                record.copyGrants = record.copyGrants?.filter(keep);
                if (!record.copyGrants?.length) delete record.copyGrants;
                if (record.previous || record.peers.length || record.copyGrants || record.storageGrants?.length) cursor.update(record);
                else cursor.delete();
            }, guard);
            store.delete(publishedKey);
            const detached = finishNetworkExit(pending);
            if (retained.length) store.put(retained, devicesKey);
            store.put(retained.length ? joinDeviceNetwork(detached, nonce()) : detached, membershipKey);
        });
    });
}

export async function devices(): Promise<Device[]> {
    const list = await transaction<Device[] | undefined>(devicesKey);
    if (list === undefined) return [];
    validateDeviceList(list);
    return list;
}

export async function recordDeviceActivity(edit: (devices: Device[]) => boolean) {
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        validateDeviceList(list);
        if (edit(list)) store.put(list, devicesKey);
    });
}

export async function findDevice(key: string): Promise<Device | undefined> {
    return (await devices()).find(device => device.key === key);
}

export async function saveDeviceLabel(device: Device, label: MemberLabel, current: () => boolean) {
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        const existing = list.find(entry => entry.key === device.key && entry.secret === device.secret);
        check(current() && existing, 'stale pairing');
        if ('name' in label) {
            const names = deviceNames(label.name, existing.proposedName);
            if (memberAlias(existing) === memberAlias(names)) return;
            delete existing.alias;
            Object.assign(existing, names);
        } else {
            // Only the committed pairing is authoritative, even across tabs.
            const kind = browserLabel(existing.kind, label.kind);
            if (kind === existing.kind) return;
            if (kind) existing.kind = kind;
            else delete existing.kind;
        }
        store.put(list, devicesKey);
    });
}

export async function saveProposedName(device: Device, name: string, current: () => boolean): Promise<boolean> {
    const proposedName = normalizeDeviceName(name);
    let changed = false;
    await transaction<Device[]>(devicesKey, (list = [], store) => {
        // A late message cannot rename a replacement pairing. Read the alias
        // from this transaction so a concurrent local edit takes precedence.
        const existing = list.find(entry => entry.key === device.key && entry.secret === device.secret);
        if (!existing || !current() || existing.proposedName === proposedName) return;
        const alias = memberAlias(existing);
        if (alias) existing.alias = alias;
        existing.proposedName = proposedName;
        existing.name = alias || proposedName;
        store.put(list, devicesKey);
        changed = true;
    });
    return changed;
}

export async function addDevice(device: Device, current: () => boolean, previous?: Device,
    membership?: DeviceNetwork, action?: Replacement): Promise<Device> {
    const { key } = device;
    let installed = membership?.role === 'owner' && device.roster ? { ...device, admission: nonce() } : device;
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        check(current(), 'stale pairing');
        validateDeviceList(list);
        const existing = list.find(entry => entry.key === key);
        // Only the owner scanning a new invitation from this exact node can
        // move a local backup into the roster. Revoke the old link's grants
        // in the same transaction. No vault is shared by joining a network.
        const admitting = action === 'admit-backup';
        if (admitting) {
            check(membership?.role === 'owner' && previous && isLocalBackup(previous) &&
                existing && isLocalBackup(existing) && device.kind === 'headless' && device.roster === true &&
                isDigest(device.secret) && !list.some(entry => entry.secret === device.secret), 'invalid backup admission');
        }
        if (previous) {
            // Consent applies to exactly the pairing shown to the user. A later
            // rename wins, but a concurrent removal or replacement cancels it.
            check(previous.key === key && existing && existing.secret === previous.secret &&
                existing.secret !== device.secret, 'stale pairing');
            const alias = memberAlias(existing);
            if (alias) installed = { ...installed, alias, name: alias };
        } else check(!existing, 'invalid pairing');
        const read = requestReader(() => check(current(), 'stale pairing'), abort);
        read(store.get(membershipKey), value => {
            const stored = readDeviceNetwork(value);
            if (!membership) {
                check(legacyPeer(device) && list.every(legacyPeer) &&
                    (value === undefined || (stored.phase === 'joined' && stored.role === 'legacy')), 'stale pairing');
            } else {
                assertNetworkCurrent(membership, stored);
                check(device.networkId && device.ownerKey, 'missing network');
                if (stored.phase === 'detached') {
                    check(device.ownerKey === key && !list.length, 'invalid owner');
                    store.delete(joinRequestsKey);
                    store.put(joinDeviceNetwork(stored, device.networkId, device.ownerKey, 'member'), membershipKey);
                } else {
                    check(stored.networkId === device.networkId && key !== device.ownerKey, 'different-network');
                    check(admitting || !list.some(peer => isLocalBackup(peer) &&
                        (peer.key === key || peer.secret === device.secret)), 'local backup conflict');
                    check((previous && !admitting) || networkDevices(list).length < 64, 'network full');
                    requireDeviceKey(store, read, device.networkId, device.ownerKey, key);
                    store.put(changeMembers(stored, device.ownerKey), membershipKey);
                }
            }
            if (existing) revokeGroupGrants(store, new Set([key]), current, abort);
            store.put(existing ? list.map(entry => entry === existing ? installed : entry) : [...list, installed], devicesKey);
            store.delete(removalRange(key));
        });
    });
    return installed;
}

export { inbox };

export async function removeDevice(device: Device, current: () => boolean) {
    const address = await inbox(device, device.key);
    await withdraw(device, '', current, address);
}

// Keep the grant scan and the pairing write in one transaction. Each cursor
// step yields to the browser, so a lock during the scan must roll it all back.
function visitVaults(store: IDBObjectStore, current: () => boolean, abort: AbortWrite,
    visit: (record: VaultState, id: string, cursor: IDBCursorWithValue) => void, done?: () => void) {
    const read = requestReader(() => check(current(), 'stale pairing'), abort);
    const range = IDBKeyRange.bound(['device-sync'], ['device-sync', []], false, true);
    read(store.openCursor(range), cursor => {
        if (!cursor) return done?.();
        visit(cursor.value, (cursor.key as string[])[1], cursor);
        cursor.continue();
    });
}

// Read the node binding, signed membership and grants on the same snapshot.
// A closed vault keeps its existing grant. Only explicit withdrawal narrows
// it. The local file id never leaves this browser.
export async function offlinePermissions(node: Device, includeGrants: boolean) {
    const io = await openCache();
    type Recipient = { key: string; id: string };
    type Share = { fileId: string; sourceId: string; recipients: Recipient[] };
    type Result = { node: Device; members: Device[]; roster?: StoredRoster['roster']; shares: Share[] };
    return new Promise<Result>((resolve, reject) => {
        const tx = io.beginTransaction('readonly');
        const store = tx.objectStore('files');
        let result: Result;
        const abort = watchFileTransaction(tx, () => resolve(result), reject);
        const read = requestReader(() => {}, abort);
        const devices = store.get(devicesKey);
        const membership = store.get(membershipKey);
        read(store.get(publishedKey), (saved?: StoredRoster) => {
            const list = devices.result as Device[];
            validateDeviceList(list);
            const network = directoryNetwork(membership.result, list);
            check(network.phase === 'joined' && network.ownerKey && network.networkId === node.networkId, 'stale network');
            const members = list.filter(peer => peer.roster && peer.networkId === network.networkId &&
                peer.ownerKey === network.ownerKey);
            const target = members.find(peer => peer.key === node.key && peer.secret === node.secret);
            check(target?.kind === 'headless', 'stale node');
            const roster = saved?.roster;
            const pinned = roster && roster.networkId === network.networkId && roster.ownerKey === network.ownerKey &&
                (network.role !== 'owner' || roster.version === network.revision);
            result = { node: target, members, roster: pinned ? roster : undefined, shares: [] };
            if (!includeGrants) return;
            const browsers = new Set(members.filter(p => p.kind !== 'headless').map(p => p.key));
            visitVaults(store, () => true, abort, (record, fileId) => {
                const copies = record.copyGrants?.filter(grant => grant.sync && record.peers.some(peer =>
                    peer.key === grant.key && !peer.paused && !peer.removed && !peer.source));
                const source = copies?.find(grant => grant.key === node.key);
                if (!source || !copies) return;
                const recipients = copies.filter(grant => browsers.has(grant.key)).map(({ key, id }) => ({ key, id }));
                result.shares.push({ fileId, sourceId: source.id, recipients });
            });
        });
    });
}

// A former source must not become a locally owned vault. Retain its
// provenance and every unresolved encrypted branch without any active grant.
function retainLocalBranch(store: IDBObjectStore, id: string, peer: Peer): boolean {
    if (!peer.source && peer.pending === undefined && peer.pendingHead === undefined) return false;
    peer.paused = peer.removed = true;
    delete peer.grantId;
    if (peer.source) store.put(true, receivedStatusKey(id, peer.source));
    return true;
}

function revokeGroupGrants(store: IDBObjectStore, keys: Set<string>, current: () => boolean, abort: AbortWrite) {
    if (!keys.size) return;
    for (const key of keys) store.delete(withdrawalKey(key));
    visitVaults(store, current, abort, (record, id, cursor) => {
        if (!record.peers.some(p => keys.has(p.key)) && !record.copyGrants?.some(g => keys.has(g.key)) &&
            !record.storageGrants?.some(g => keys.has(g.key))) return;
        discardLegacyVisibility(record);
        for (const key of keys) revokeUploads(store, id, record, key);
        if (record.peers.some(peer => peer.source && keys.has(peer.key))) stopEditors(record);
        record.peers = record.peers.filter(peer => !keys.has(peer.key) || retainLocalBranch(store, id, peer));
        notifyReportCommit(store, id);
        record.copyGrants = record.copyGrants?.filter(grant => !keys.has(grant.key));
        if (record.editorPolicy || record.peers.length || record.copyGrants?.length || record.storageGrants?.length || record.previous) cursor.update(record);
        else cursor.delete();
    });
}

// Until a downloaded vault is unlocked, its root (and therefore scope) is
// unknown. Keep the latest withdrawal per scope so an in-flight import can
// compare against its pre-download snapshot, including across browser tabs.
export const withdrawalKey = (key: string) => ['device-sync-withdrawal', key];
export type Withdrawals = Map<string, string>;
export async function withdrawals(key: string): Promise<Withdrawals> {
    return await transaction<Withdrawals | undefined>(withdrawalKey(key)) ?? new Map();
}

// An empty scope means unpair. The inbound path never queues a reply notice
// and never touches the KDBX record. Check the pairing again inside the write.
export async function withdraw(device: Device, scope: string, current: () => boolean, outgoing?: string) {
    const secret = scope && await grantSecret(scope, device.secret);
    let fileId: string | undefined;
    const { key } = device;
    await transaction<Device[]>(devicesKey, (list = [], store, abort) => {
        validateDeviceList(list);
        const existing = list.find(d => d.key === key && d.secret === device.secret);
        check(current() && existing, 'stale pairing');
        if (!scope) {
            // Never infer authority from the supplied peer or optional wire
            // metadata. Read the local role in the same write as the roster.
            const read = requestReader(() => check(current(), 'stale pairing'), abort);
            return read(store.get(membershipKey), value => {
                const network = directoryNetwork(value, list);
                const local = isLocalBackup(existing);
                if (!local && network.role === 'member') {
                    check(!outgoing && key === network.ownerKey, 'owner required');
                    stageExit(store, network, list, true);
                    return;
                }
                if (network.role === 'legacy' && list.length === 1) {
                    store.put(finishNetworkExit(beginNetworkExit(network)), membershipKey);
                } else if (!local && network.role === 'owner') {
                    check(network.ownerKey && key !== network.ownerKey, 'invalid owner');
                    store.put(changeMembers(network, network.ownerKey), membershipKey);
                }
                store.put(list.filter(d => d.key !== key), devicesKey);
                store.delete(removalRange(key));
                if (outgoing && !local) enqueue(store, key, '', outgoing);
                revokeGroupGrants(store, new Set([key]), current, abort);
            });
        }
        const marker = withdrawalKey(key);
        const read = requestReader(() => check(current(), 'stale pairing'), abort);
        read(store.get(marker), (history: Withdrawals = new Map()) => {
            history.set(scope, nonce());
            store.put(history, marker);
        });
        visitVaults(store, current, abort, (record, id, cursor) => {
            const grant = record.peers.find(peer => peer.key === key && peer.secret === secret);
            const storage = record.storageGrants?.some(g => g.key === key && g.scope === scope);
            if (storage || (grant && !grant.removed)) {
                fileId = id;
                revokeUploads(store, id, record, key, grant ? undefined : scope);
                if (grant) {
                    grant.paused = grant.removed = true;
                    if (grant.source) {
                        stopEditors(record);
                        store.put(true, receivedStatusKey(id, grant.source));
                    }
                    record.copyGrants = record.copyGrants?.filter(g => g.key !== key || !g.sync);
                }
                cursor.update(record);
                notifyReportCommit(store, id);
            }
        });
    });
    return fileId;
}

export const grantSecret = (scope: string, secret: string) => hash(encode('grant', scope, secret).buffer);

// Check persisted consent even when the vault is closed. A locked tab,
// a failed read or an offline peer is never evidence that a grant was removed.
export async function hasGrant(device: Device, scope: string) {
    const secret = await grantSecret(scope, device.secret);
    const db = await cacheDb();
    return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction('files', 'readonly');
        const store = tx.objectStore('files');
        const request = store.openCursor(IDBKeyRange.bound(['device-sync'], ['device-sync', []], false, true));
        let found = false;
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const record: VaultState = cursor.value;
            found = record.peers.some(p => p.key === device.key && p.secret === secret && !p.paused);
            if (!found) cursor.continue();
        };
        tx.oncomplete = () => resolve(found);
        tx.onabort = () => reject(tx.error || Error('storage'));
    });
}

// An explicit local removal queues a signed disconnect, never a remote delete.
// No filename, local ID, grant secret or vault bytes survive in the notice.
const removalKey = 'device-sync-removal';
export interface Removal { key: string; scope: string; token: string; expires: number; address?: string }
export const removalId = (key: string, scope: string) => [removalKey, key, scope];
const removalRange = (key: string) => IDBKeyRange.bound([removalKey, key], [removalKey, key, []], false, true);
function enqueue(store: IDBObjectStore, key: string, scope: string, address?: string) {
    const notice: Removal = { key, scope, token: nonce(), expires: Date.now() + 30 * 86400000 };
    if (address) notice.address = address;
    store.put(notice, removalId(key, scope));
}
// Explicitly stopping a vault is bilateral. Suspending the app or disconnecting
// the network never invokes this path. Keep the merge baseline for a later opt-in.
function stopEditors(record: VaultState) {
    for (const peer of record.peers) if (peer.editor) peer.paused = true;
}

export function stopGrants(store: IDBObjectStore, fileId: string, record: VaultState, scope: string, selected?: Peer) {
    if (!selected) delete record.historyShare;
    if (selected?.source) stopEditors(record);
    revokeUploads(store, fileId, record, selected?.key);
    for (const peer of selected ? [selected] : record.peers) {
        if (peer.paused) continue;
        peer.paused = true;
        peer.scope = scope;
        if (!peer.editor) enqueue(store, peer.key, scope);
    }
}
export function queueRemovals(store: IDBObjectStore, id: string) {
    const request = store.get(vaultStateKey(id));
    request.onsuccess = () => {
        const record: VaultState | undefined = request.result;
        for (const { key, scope, removed, editor } of record?.peers || []) {
            if (editor || removed || !isDigest(scope)) continue;
            enqueue(store, key, scope);
        }
    };
}
export async function pendingRemovals(): Promise<Removal[]> {
    const db = await cacheDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readonly');
        const range = IDBKeyRange.bound([removalKey], [removalKey, []], false, true);
        const request = tx.objectStore('files').getAll(range);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error || Error('storage'));
    });
}
export async function clearRemoval(notice: Removal) {
    const id = removalId(notice.key, notice.scope);
    await transaction<Removal>(id, (current, store) => {
        if (current?.token === notice.token) store.delete(id);
    });
}

// A queued notice can be cancelled by re-enrollment or replaced by another
// withdrawal while its transport is still negotiating. Read the committed
// token immediately before dispatch, including for whole-network notices.
export async function isCurrentRemoval(notice: Removal) {
    const current = await transaction<Removal | undefined>(removalId(notice.key, notice.scope));
    return current?.token === notice.token && current.expires > Date.now();
}
