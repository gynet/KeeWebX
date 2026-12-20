import { vaultRoot } from 'app/vault-sync-host';
import { linkedFileStorage } from '@keewebx/linked-local-file/contract';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import { vaultDisplayName } from 'app/vault-location';
import { hash } from '@keewebx/crypto';
import { Icon } from 'ui-kit/mark';
import { t } from 'app/i18n';
import { PauseVaultSync } from './vault-sync-method';
import { hasPendingDrafts } from 'app/pending-drafts';
import { hasSavedVersion, eligible, ownsVault, recoveryGuard } from './host';
import { memberIcon, presence, type Presence } from './member-state';
import {
    backupConfirmed, backupState, confirmationDate, progressFor, receivedBackups, receivedBackupState,
    receivedMembers, vaultDeviceProgress,
    type BackupReceipt, type ConnectionState, type MemberReceipt, type Receipt
} from './progress';
import { runtime } from './runtime';
import { isRosterMember } from './device-groups';
import { cacheDb, devices, state, type Device, type VaultState } from './store';
import { scope } from './enrollment';
import { hasPublishedHistory } from './network/publication';
import { queueReport, savedReport, unsavedReport, type StorageProgress } from './revisions/report';
import { watchReport } from './revisions/report-changes';
import { storageTargets, type StorageTarget } from './revisions/destinations';
import { MissingFileError } from './revisions/transaction';
import { offerId, ownerTag, type ShareSource } from '@keewebx/sync/catalog';

interface Report {
    file: FileModel;
    fileId: string;
    database: FileModel['db'];
    editSeq: number;
    syncDate: Date | null;
    revision: string;
    peers: Receipt[];
    queued?: number;
    storage?: StorageProgress;
    hasStorage?: boolean;
    linked: boolean;
    ready: boolean;
    reportVersion: number;
    head: string;
    previous: boolean;
    incoming?: { source: ShareSource; owner: Device; directory: Device[] };
    directoryVersion: string;
    sharing?: {
        source?: string;
        names: string[];
        shared: Set<string>;
        linked: Set<string>;
        backups: Map<string, string>;
        historyNetworkId?: string;
        targets?: Map<string, StorageTarget>;
    };
    error?: 'missing' | 'unavailable';
}

export function deviceName(device: Pick<Receipt, 'name' | 'key'>) {
    return device.name || t('Device {}', device.key.slice(-6));
}

type ShareMode = 'copy' | 'sync';

function shareMode(record: VaultState, key: string, id: string): ShareMode | undefined {
    const grant = record.copyGrants?.find(g => g.key === key && g.id === id);
    if (!grant) return;
    // Earlier grants allowed copying only, even if the devices also synced manually.
    return grant.sync === true ? 'sync' : 'copy';
}

export function MeshNotice({ model }: { model: AppModel }) {
    const [notice, setNotice] = useState('');
    useEffect(() => {
        let timer: number | undefined;
        const clear = () => { clearTimeout(timer); setNotice(''); };
        const unsubscribe = getSessionAccess(model).subscribeInvalidation(clear);
        const disconnect = runtime(model).onDisconnect((device, id) => {
            const name = deviceName(device);
            const file = id && model.files.get(id);
            clearTimeout(timer);
            setNotice(!id ? t('{} disconnected this device. Your vaults are unchanged.', name) :
                file && eligible(model, file) ? t('{} stopped syncing {}. Your copy is unchanged.', name, vaultDisplayName(model, file)) :
                t('{} stopped syncing a vault. Your copy is unchanged.', name));
            timer = window.setTimeout(clear, 12000);
        });
        return () => { unsubscribe(); disconnect(); clearTimeout(timer); };
    }, [model]);
    return notice ? <div class="device-sync-notice kx-overlay">
        <span role="status">{notice}</span>
        <button type="button" class="link" onClick={() => setNotice('')}>{t('Dismiss')}</button>
    </div> : null;
}

async function hasStorageSelection(file: FileModel, record: VaultState) {
    if (!record.storageGrants?.length) return false;
    const vaultId = await scope(file);
    return record.storageGrants.some(grant => grant.scope === vaultId);
}

type TargetMap = ReadonlyMap<string, StorageTarget>;

// Share the settings report with the per-device catalogs. An absent report
// means the vault is still loading, not that every device can edit it.
export function useStorageTargets() {
    const [targets, setTargets] = useState(() => new Map<FileModel, TargetMap>());
    const register = useCallback((file: FileModel, choices: TargetMap) => {
        setTargets(previous => new Map(previous).set(file, choices));
        return () => setTargets(previous => {
            const next = new Map(previous);
            next.delete(file);
            return next;
        });
    }, []);
    function selectedVaults(key: string) {
        let count = 0;
        for (const choices of targets.values()) if (choices.get(key)?.selected) count++;
        return count;
    }
    return { register, selectedVaults };
}

// Catalog publication is independent of live sync. Avoid reopening the
// catalog on every save, queue update, or device status change.
function usePublishedHistory(model: AppModel, file: FileModel) {
    const { id: fileId, db: database } = file;
    const available = eligible(model, file) && ownsVault(model, file) && !file.created;
    const membership = runtime(model).membershipVersion;
    const [published, setPublished] = useState<FileModel['db']>();
    const [version, refresh] = useState(0);
    useEffect(() => {
        setPublished(undefined);
        if (!available) return;
        const controller = new AbortController();
        let stop: (() => void) | undefined;
        async function inspect() {
            const current = recoveryGuard(model, file, () => controller.signal.throwIfAborted());
            const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
            current();
            stop = watchReport(db, fileId, () => refresh(n => n + 1), 'publication');
            if (await hasPublishedHistory(db, { fileId, vaultId, current })) {
                current();
                setPublished(database);
            }
        }
        // An unavailable catalog must not suppress ordinary sharing status.
        void inspect().catch(() => {});
        return () => { controller.abort(); stop?.(); };
    }, [model, file, fileId, database, available, membership, version]);
    return available && published === database;
}

// Both surfaces subscribe to runtime changes through their parent. Only read
// IndexedDB when this vault's saved version, grants or receipts change.
export function useVaultReport(model: AppModel, file: FileModel, register?: ReturnType<typeof useStorageTargets>['register']) {
    const sync = runtime(model);
    // Opening an untouched editor holds incoming writes but does not create a revision.
    const ready = hasSavedVersion(model, file) && !hasPendingDrafts(file.id);
    const linked = file.storage === linkedFileStorage;
    const revision = sync.receiptVersion(file);
    const directoryVersion = sync.deviceListVersion;
    const { id: fileId, db: database, editSeq, syncDate, created } = file;
    const received = model.fileInfos.get(fileId)?.shareSource;
    const root = vaultRoot(file);
    const [report, setReport] = useState<Report>();
    const [reportVersion, refreshReport] = useState(0);
    useEffect(() => {
        let active = true;
        let stop: (() => void) | undefined;
        const stamp = { file, fileId, database, editSeq, syncDate, revision, linked, ready, reportVersion, directoryVersion };
        async function read(): ReturnType<typeof savedReport> {
            const db = await cacheDb();
            if (active) stop = watchReport(db, fileId, () => refreshReport(n => n + 1));
            if (linked) return queueReport(db, fileId, await scope(file));
            if (!ready) return created ? { record: await state(fileId) } : unsavedReport(db, fileId);
            return savedReport(db, fileId, await scope(file));
        }
        void read().then(async ({ record, bytes, queued, storage: receipts }) => {
            if (!active) return;
            if (linked) {
                setReport({ ...stamp, peers: [], head: '', previous: false, queued, hasStorage: queued !== undefined });
                return;
            }
            // Stopping a configured destination must remain possible when
            // unsaved changes prevent a current-version report.
            const hasStorage = ready ? queued !== undefined : await hasStorageSelection(file, record);
            const directory = received || record.copyGrants?.length || record.peers.length ? await devices() : [];
            const peers = record.peers.map(peer => {
                const { key, head, confirmed, paused, removed, pending, pendingHead } = peer;
                const device = directory.find(item => item.key === key);
                return {
                    name: device?.name ?? peer.name, kind: device?.kind, reportedForm: device?.reportedForm,
                    key, head, confirmed, paused, removed, pendingHead, pending: !!pending
                };
            });
            const saved = receipts?.contentHash ?? (bytes && await hash(bytes));
            let incoming: Report['incoming'];
            const sharing: Report['sharing'] = { names: [], shared: new Set(), linked: new Set(), backups: new Map() };
            if (register && !received && !created) {
                const vaultId = await scope(file);
                if (record.historyShare?.vaultId === vaultId) sharing.historyNetworkId = record.historyShare.networkId;
                sharing.targets = await storageTargets(await cacheDb(), fileId, vaultId, record, () => {
                    if (!active || file.db !== database || file.id !== fileId) throw Error('vault changed');
                });
            }
            if (received || record.copyGrants?.length) {
                for (const device of directory) {
                    if (received) {
                        if (received.owner !== await ownerTag(device, received.id) ||
                            received.id !== await offerId(device, root)) continue;
                        sharing.source = device.key;
                        const link = record.peers.find(peer => peer.key === device.key);
                        if (isRosterMember(device) && device.kind !== 'headless' && link?.source?.id === received.id &&
                            link.source.owner === received.owner && !link.paused && !link.removed && !link.awaitingConsent) {
                            incoming = { source: received, owner: device, directory };
                        }
                    } else {
                        const id = await offerId(device, root);
                        const mode = shareMode(record, device.key, id);
                        if (!mode) continue;
                        sharing.shared.add(device.key);
                        if (device.kind === 'headless') sharing.backups.set(device.key, deviceName(device));
                        if (mode === 'sync') sharing.linked.add(device.key);
                    }
                    sharing.names.push(deviceName(device));
                }
            }
            // Another tab can replace the saved file while this editor still
            // holds the previous one. Dates and queue counts remain useful,
            // but neither kind of receipt can describe the open version.
            if (!active) return;
            const matches = saved !== undefined && saved === await sync.openedContentHash(file);
            const head = matches && bytes ? saved : '';
            const storage = matches ? receipts : undefined;
            if (active) setReport({ ...stamp, peers, head, queued, storage, hasStorage, incoming, sharing, previous: !!record.previous });
        }).catch(async error => {
            if (!active) return;
            if (error instanceof MissingFileError) {
                setReport({ ...stamp, peers: [], head: '', previous: false, error: 'missing' });
                return;
            }
            // A damaged queue must not hide the controls for stopping it.
            // Read the selection independently, without inferring any counts.
            const fallback: Report = { ...stamp, peers: [], head: '', previous: false, error: 'unavailable' };
            try {
                const record = await state(fileId);
                fallback.hasStorage = await hasStorageSelection(file, record);
                fallback.previous = !!record.previous;
            } catch { /* An unreadable selection leaves only the error visible. */ }
            if (active) setReport(fallback);
        });
        return () => { active = false; stop?.(); };
    }, [sync, file, fileId, database, editSeq, syncDate, created, linked, ready, revision, directoryVersion, received, root, reportVersion, register]);
    const record = report?.file === file && report.fileId === fileId && report.database === database ? report : undefined;
    const targets = record?.sharing?.targets;
    useLayoutEffect(() => targets && register?.(file, targets), [file, targets, register]);
    const latest = record?.ready === ready && record.linked === linked && record.editSeq === editSeq &&
        record.syncDate === syncDate && record.revision === revision && record.reportVersion === reportVersion;
    const valid = latest && !record.error;
    const current = ready && valid;
    const hasStorage = latest && record.hasStorage;
    const queued = (ready || linked) && valid ? record.queued : undefined;
    const storage = current ? record.storage : undefined;
    const peers = record?.peers ?? [];
    const currentHead = current ? record.head : '';
    const progress = progressFor(peers, currentHead,
        peer => sync.config.enabled ? sync.status(file, peer) : undefined, record?.sharing);
    const nodes = Array.from(record?.sharing?.backups ?? [], ([key, name]): BackupReceipt => ({
        key, name, status: nodePresence(model, key),
        backup: backupState(ready, current, current && sync.peerSessions.confirmed(key, file, record.head))
    }));
    // A node may report a stored snapshot while the owner is offline.
    // Recheck live reports on each catalog update without rereading the file.
    const incoming = record?.incoming;
    let members: MemberReceipt[] = [];
    if (incoming && received && incoming.source.id === received.id && incoming.source.owner === received.owner &&
        record.directoryVersion === directoryVersion && sync.config.enabled) {
        const { owner, directory } = incoming;
        const backups = receivedBackups(received.id, owner, directory, sync.offlineVaults.backups());
        const reports = sync.peerSessions.vaultReports.members(received.id, owner, directory);
        const shared = receivedMembers(reports, peers, backups, currentHead);
        members = shared.members;
        for (const { node, head } of shared.nodes) {
            const status = nodePresence(model, node.key);
            const backup = receivedBackupState(ready, status, currentHead, head,
                () => sync.offlineVaults.memberStatus(node.key, received.id, currentHead));
            nodes.push({ key: node.key, name: deviceName(node), status, backup });
        }
    }
    const names = record?.sharing?.names.join(', ');
    const published = usePublishedHistory(model, file);
    const withdrawn = received && peers.some(peer => peer.key === record?.sharing?.source && peer.removed);
    const deviceProgress = vaultDeviceProgress(progress.selected, progress.confirmed, nodes, members);
    const confirmations = deviceProgress.total > 0 ? t('Mesh · {} of {} confirmed',
        String(deviceProgress.confirmedCount), String(deviceProgress.total)) : undefined;
    const backupConfirmations = nodes.length > 0 ? t('Mesh · Backups {} of {}',
        String(deviceProgress.confirmedBackups), String(nodes.length)) : undefined;
    const backupOnly = !received && nodes.length > 0 && record?.sharing?.shared.size === nodes.length;
    const direction = withdrawn ? t('Sharing stopped') : received ? t('Received') : backupOnly ? t('Backup only') :
        names ? t('Shared') : published ? t('History shared') : '';
    const description = withdrawn ? t('The owner stopped sharing this vault. This local copy no longer receives updates.') :
        names ? received ? t('Received from {}', names) : backupOnly ? t('Back up to {}', names) :
            t('Shared with {}', names) : direction;
    return {
        ...progress, peers, nodes, deviceProgress, confirmations, backupConfirmations,
        ready, current, queued, storage, hasStorage, direction, description, received, published,
        sharing: record?.sharing, previous: record?.previous, missing: record?.error === 'missing',
        error: record?.error === 'missing' ? t('The browser copy is missing. Save a separate copy before closing this vault.') :
            record?.error ? t('Could not update sync data. Check browser storage and try again.') : undefined
    };
}

export function nodePresence(model: AppModel, key: string): Presence {
    const sync = runtime(model);
    return presence(sync.config.enabled, navigator.onLine === false, sync.peerSessions.status(key));
}

export function statusLabel(status: Presence) {
    switch (status) {
        case 'online': return t('Online');
        case 'connecting': return t('Connecting…');
        case 'offline': return t('This browser is offline');
        case 'paused': return t('Sync paused');
        case 'disconnected': return t('Not connected');
    }
}

function backupLabel(state: BackupReceipt['backup']) {
    switch (state) {
        case 'unsaved': return t('Unsaved changes');
        case 'different': return t('The vault owner’s backup differs from your version');
        case 'sending': return t('Backing up your version…');
        case 'failed': return t('Could not back up your version');
        case 'stored': return t('Your version is backed up');
        case 'confirmed': return t('Backup confirmed for this version');
        case 'unconfirmed': return t('Backup not confirmed');
    }
}

function NodeBackup({ node, children }: { node: BackupReceipt; children?: ComponentChildren }) {
    const { name, status, backup } = node;
    return <div class="vault-device-row vault-headless" role="status" data-presence={status}
        data-backup={backupConfirmed(backup) ? 'confirmed' : backup}>
        <Icon name="server" size={16} />
        <strong>{name}</strong>
        <span>{statusLabel(status)}</span>
        <small>{backupLabel(backup)}</small>
        {children}
    </div>;
}

function ReceiptLine({ message, date, current, lastVersion }: {
    message: string | undefined;
    date?: Date;
    current: boolean;
    lastVersion?: 'same' | 'different';
}) {
    const last = date && t('Last confirmed {}', date.toLocaleString());
    // The timestamp belongs to the receipt, never to a disconnect, retry or
    // ongoing sync. A matching receipt can predate the current connection.
    const history = !current && date && (lastVersion === 'same' ? t('This version last confirmed') :
        lastVersion === 'different' ? t('Last confirmation was for a different version') : t('Last confirmed'));
    return <>
        {history && message && <small class="muted">{message}</small>}
        <small class="muted vault-receipt">
            <span title={current ? t('Current version confirmed') : undefined}>{history || message}</span>
            {date && <time title={last} aria-label={last} dateTime={date.toISOString()}>
                {date.toDateString() === new Date().toDateString()
                    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
                    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
            </time>}
        </small>
    </>;
}

export function DeviceReceipt({ model, file, peer, status, confirmed, ready, lastVersion, originalOwner }: {
    model: AppModel; file: FileModel; peer: Receipt; status: ConnectionState | undefined;
    confirmed: boolean; ready: boolean; lastVersion?: 'same' | 'different'; originalOwner?: boolean;
}) {
    const sync = runtime(model);
    const isCurrent = confirmed && sync.config.enabled && ready && !peer.removed && !peer.paused && status !== 'review';
    const message = peer.removed ? t('Sync stopped on the other device') : peer.paused ? t('Paused') : status === 'review' ? t('Review changes in the vault') :
        !sync.config.enabled ? t('Paused') : !ready ? t('Unsaved changes') :
        isCurrent ? t('Confirmed') :
        status === 'failed' ? t('Vault sync interrupted') : status === 'syncing' ? t('Syncing…') :
        nodePresence(model, peer.key) === 'online' ? t('Waiting for vault confirmation') : t('Waiting for the other device');
    return <>
        <ReceiptLine message={originalOwner ? t('Original owner · {}', message) : message}
            date={confirmationDate(peer.confirmed)} current={isCurrent} lastVersion={lastVersion} />
        {status === 'failed' && ready && !peer.pending && !peer.removed && !peer.paused && <button type="button" class="link"
            onClick={() => sync.retryFailed(file, peer)}>{t('Retry connection')}</button>}
    </>;
}

function BrowserRow({ model, device, children }: {
    model: AppModel; device: Pick<Device, 'key' | 'name' | 'kind' | 'reportedForm'>; children: ComponentChildren;
}) {
    const status = nodePresence(model, device.key);
    return <div class="vault-device-row" role="status" data-presence={status}>
        <Icon name={memberIcon(device.kind, device.reportedForm)} size={16} />
        <strong>{deviceName(device)}</strong>
        <span>{statusLabel(status)}</span>
        {children}
    </div>;
}

// The sidebar and the vault panel show the same receipts. An active link
// belongs here, outside the controls for connecting separate copies.
export function VaultDeviceRows({ model, file, report }: {
    model: AppModel; file: FileModel; report: ReturnType<typeof useVaultReport>;
}) {
    const { states, lastVersion, confirmed, ready, deviceProgress: { peers, backups, members } } = report;
    const receipt = (peer: Receipt) => <DeviceReceipt model={model} file={file} peer={peer} status={states.get(peer)}
        originalOwner={backups.length > 0 && peer.key === report.sharing?.source}
        lastVersion={lastVersion.get(peer)} confirmed={confirmed.includes(peer)} ready={ready} />;
    return <>
        {peers.map(peer => <BrowserRow key={peer.key} model={model} device={peer}>{receipt(peer)}</BrowserRow>)}
        {members.map(member => {
            const message = !ready ? t('Unsaved changes') : member.version === 'same' ? t('Confirmed') :
                member.version === 'different' ? undefined : t('Waiting for vault confirmation');
            return <BrowserRow key={member.key} model={model} device={member}>
                <ReceiptLine message={message} date={member.date} current={member.version === 'same'} lastVersion={member.version} />
            </BrowserRow>;
        })}
        {report.confirmations && backups.length > 1 && <small role="status">{report.backupConfirmations}</small>}
        {backups.map(({ node, peer }) => <NodeBackup key={node.key} node={node}>
            {peer && receipt(peer)}
        </NodeBackup>)}
    </>;
}

function VaultStatus({ model, file }: { model: AppModel; file: FileModel }) {
    // A remote update replaces file.db and briefly removes the disclosure
    // while the new report loads. Keep the user's choice with this vault.
    const [expanded, setExpanded] = useState(false);
    const report = useVaultReport(model, file);
    const { review, queued, hasStorage, storage, error, waiting,
        direction, description, received, nodes, published } = report;
    if (error) return <small role="status">{error}</small>;
    const hasBackup = nodes.length > 0 && !received;
    const label = hasBackup ? published ? t('History shared') : '' : direction;
    const badge = label ? <span class="vault-share" data-direction={received ? 'in' : 'out'} title={hasBackup ? label : description}>
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 13 13 3M4 3h9v9" />
        </svg>
        {label}
    </span> : null;
    // An empty outbox alone says nothing about delivery of the open version.
    const receipts = storage && t('Storage receipts for this version · {} of {}',
        String(storage.confirmed), String(storage.total));
    const destination = hasStorage && <small class="vault-storage" role="status" title={queued ? receipts : undefined}>
        {queued ? t('Queued uploads · {}', String(queued)) : receipts ?? t('Storage destination selected')}
    </small>;
    const overview = <>{badge}{destination}</>;
    const { peers, members, total, confirmedCount, confirmedBackups } = report.deviceProgress;
    if (!total && !nodes.length) return overview;
    const waitingForDevice = !nodes.length && !members.length && waiting &&
        !peers.some(peer => nodePresence(model, peer.key) === 'online');
    const complete = total ? confirmedCount === total : confirmedBackups === nodes.length;
    const status = review ? 'review' : complete ? 'confirmed' : 'waiting';
    return <>{overview}<details class="vault-p2p" data-status={status}
        open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary>
            <Icon name={review ? 'exclamation-triangle' : total ? 'sync-alt' : 'server'} size={15} />
            <span role="status">{review ? t('Mesh · Review changes') :
                waitingForDevice ? t('Mesh · Waiting for device') : report.confirmations ?? report.backupConfirmations}</span>
        </summary>
        <div>
            <VaultDeviceRows model={model} file={file} report={report} />
            <PauseVaultSync model={model} file={file} />
        </div>
    </details></>;
}

export function VaultDeviceStatus({ model, file }: { model: AppModel; file: FileModel }) {
    return eligible(model, file) ? <VaultStatus key={file.id} model={model} file={file} /> : null;
}
