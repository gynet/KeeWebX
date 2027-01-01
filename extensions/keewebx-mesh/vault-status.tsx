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
import { syncStatusIcons } from 'ui-kit/sync-status';
import { AnchoredDialog } from 'ui-kit/anchored-dialog';
import type { SyncStatusProps, SyncIndicator } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { PauseVaultSync } from './vault-sync-method';
import { hasPendingDrafts } from 'app/pending-drafts';
import { hasSavedVersion, eligible, ownsVault, recoveryGuard } from './host';
import { memberIcon, type DisplayPresence } from './member-state';
import { deviceName, nodePresence, sessionPresence, statusLabel } from './member-presence';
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

export type VaultAccess = NonNullable<Report['sharing']>;

// Share the settings report with the per-device catalogs. An absent report
// means the vault is still loading, not that every device can edit it.
export function useStorageTargets() {
    const [access, setAccess] = useState(() => new Map<FileModel, VaultAccess>());
    const register = useCallback((file: FileModel, sharing: VaultAccess) => {
        setAccess(previous => new Map(previous).set(file, sharing));
        return () => setAccess(previous => {
            const next = new Map(previous);
            next.delete(file);
            return next;
        });
    }, []);
    function selectedVaults(key: string) {
        let count = 0;
        for (const sharing of access.values()) if (sharing.targets?.get(key)?.selected) count++;
        return count;
    }
    return { register, selectedVaults, access };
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
                    key, head, confirmed, paused, removed, pendingHead, pending: !!pending, editor: !!peer.editor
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
            // Leaving removes the old directory. The local provenance marker
            // still identifies the stopped source without granting any access.
            if (received) sharing.source = record.peers.find(peer => peer.removed &&
                peer.source?.id === received.id && peer.source.owner === received.owner)?.key;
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
    const sharing = record?.sharing;
    const latest = record?.ready === ready && record.linked === linked && record.editSeq === editSeq &&
        record.syncDate === syncDate && record.revision === revision && record.reportVersion === reportVersion;
    const valid = latest && !record.error;
    // Never reuse the previous admission's grants while refreshing the directory.
    const currentDirectory = valid && record.directoryVersion === directoryVersion;
    useLayoutEffect(() => {
        if (currentDirectory && sharing?.targets) return register?.(file, sharing);
    }, [file, sharing, register, currentDirectory]);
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
    let presenceOnly: MemberReceipt[] = [];
    let inactiveOwner: Receipt | undefined;
    if (incoming && received && incoming.source.id === received.id && incoming.source.owner === received.owner &&
        record.directoryVersion === directoryVersion && sync.config.enabled) {
        const { owner, directory } = incoming;
        const backups = receivedBackups(received.id, owner, directory, sync.offlineVaults.backups());
        const online = sessionPresence(model, owner.key) === 'online';
        const reports = sync.peerSessions.vaultReports.members(received.id, owner, directory);
        if (!online && !reports.length) {
            for (const device of directory) {
                if (device.kind === 'headless' && sessionPresence(model, device.key) === 'online' &&
                    sync.offlineVaults.reportedNode(owner, received.id, device)) reports.push({ device });
            }
        }
        const shared = receivedMembers(reports, peers, backups, currentHead);
        // The owner's channel may linger until its heartbeat expires. Do
        // not turn those display-only names into pending sync operations.
        members = online ? shared.members : [];
        presenceOnly = online ? shared.presenceOnly : [...shared.members, ...shared.presenceOnly];
        // An independently connected node can be shown without a receipt.
        // Keep the original editor link and its history intact for reconnect.
        const independent = progress.selected.some(peer => peer.editor && sessionPresence(model, peer.key) === 'online');
        if (!online && !progress.review && (independent || backups.length ||
            shared.nodes.some(({ node }) => sessionPresence(model, node.key) === 'online'))) {
            inactiveOwner = progress.selected.find(peer => peer.key === owner.key);
        }
        for (const { node, head } of shared.nodes) {
            const status = nodePresence(model, node.key);
            const backup = receivedBackupState(ready, sessionPresence(model, node.key), currentHead, head,
                () => sync.offlineVaults.memberStatus(node.key, received.id, currentHead));
            nodes.push({ key: node.key, name: deviceName(node), status, backup });
        }
    }
    const names = record?.sharing?.names.join(', ');
    const published = usePublishedHistory(model, file);
    const withdrawn = received && peers.some(peer => peer.key === record?.sharing?.source && peer.removed);
    const deviceProgress = vaultDeviceProgress(progress.selected.filter(peer => peer !== inactiveOwner),
        progress.confirmed, nodes, members);
    const confirmations = deviceProgress.total > 0 ? t('Mesh · {} of {} confirmed',
        String(deviceProgress.confirmedCount), String(deviceProgress.total)) : undefined;
    const backupConfirmations = nodes.length > 0 ? t('Mesh · Backups {} of {}',
        String(deviceProgress.confirmedBackups), String(nodes.length)) : undefined;
    const backupOnly = !received && nodes.length > 0 && record?.sharing?.shared.size === nodes.length;
    const direction = withdrawn ? t('Sharing stopped') : received ? t('Received') : backupOnly ? t('Backup only') :
        names ? t('Shared') : published ? t('History shared') : '';
    const description = withdrawn ? t('Sharing has stopped. This local copy no longer receives updates.') :
        names ? received ? t('Received from {}', names) : backupOnly ? t('Back up to {}', names) :
            t('Shared with {}', names) : direction;
    return {
        ...progress, peers, nodes, inactiveOwner, presenceOnly, deviceProgress, confirmations, backupConfirmations,
        ready, current, queued, storage, hasStorage, direction, description, received, published,
        sharing: record?.sharing, previous: record?.previous, missing: record?.error === 'missing',
        error: record?.error === 'missing' ? t('The browser copy is missing. Save a separate copy before closing this vault.') :
            record?.error ? t('Could not update sync data. Check browser storage and try again.') : undefined
    };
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

function DeviceRow({ compact, status, name, icon, receipt, message, backup, children }: {
    compact: boolean; status: DisplayPresence; name: string; icon: string; receipt: ConnectionState;
    message: string; backup?: BackupReceipt['backup']; children: ComponentChildren;
}) {
    const row = {
        'data-presence': status,
        'data-backup': backup && (backupConfirmed(backup) ? 'confirmed' : backup),
        class: backup ? 'vault-device-row vault-headless' : 'vault-device-row'
    };
    const identity = <><Icon name={icon} size={16} /><strong title={name}>{name}</strong></>;
    const presence = statusLabel(status);
    if (!compact) return <div {...row} role="status">
        {identity}<span class="vault-device-presence">{presence}</span>{children}
    </div>;
    return <details {...row} data-receipt={receipt}>
        <summary>
            {identity}
            <span class="vault-receipts__presence" title={presence}>{presence}</span>
            <span class="vault-receipts__mark" role="img" aria-label={message} title={message}>
                <Icon name={syncStatusIcons[receipt]} />
            </span>
            <Icon name="chevron-down" size={13} />
        </summary>
        <div class="vault-receipts__detail">{children}</div>
    </details>;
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

export function DeviceReceipt({ model, file, peer, status, confirmed, ready, lastVersion, originalOwner, row }: {
    model: AppModel; file: FileModel; peer: Receipt; status: ConnectionState | undefined;
    confirmed: boolean; ready: boolean; lastVersion?: 'same' | 'different'; originalOwner?: boolean;
    row?: 'compact' | 'full';
}) {
    const sync = runtime(model);
    const connection = nodePresence(model, peer.key);
    const isCurrent = confirmed && sync.config.enabled && ready && !peer.removed && !peer.paused && status !== 'review';
    const message = peer.removed ? t('Sync stopped on the other device') : peer.paused ? t('Paused') : status === 'review' ? t('Review changes in the vault') :
        !sync.config.enabled ? t('Paused') : !ready ? t('Unsaved changes') :
        isCurrent ? t('Confirmed') :
        status === 'failed' ? t('Vault sync interrupted') : status === 'syncing' ? t('Syncing…') :
        connection === 'online' ? t('Waiting for vault confirmation') : t('Waiting for the other device');
    const details = <>
        <ReceiptLine message={originalOwner ? t('Original owner · {}', message) : message}
            date={confirmationDate(peer.confirmed)} current={isCurrent} lastVersion={lastVersion} />
        {status === 'failed' && ready && !peer.pending && !peer.removed && !peer.paused && <button type="button" class="link"
            onClick={() => sync.retryFailed(file, peer)}>{t('Retry connection')}</button>}
    </>;
    if (!row) return details;
    const receipt = isCurrent ? 'confirmed' : status === 'review' ? 'review' :
        ready && (status === 'syncing' || status === 'failed') ? status : 'waiting';
    return <DeviceRow compact={row === 'compact'} status={connection} name={deviceName(peer)}
        icon={memberIcon(peer.kind, peer.reportedForm)} receipt={receipt} message={message}>
        {details}
    </DeviceRow>;
}

function ReceiptGroup({ title, count, total, children }: {
    title: string; count: number; total: number; children: ComponentChildren;
}) {
    if (!total) return null;
    return <section class="vault-receipts" aria-label={title}>
        <h3>{title}<span>{count}/{total}</span></h3>
        {children}
    </section>;
}

// Both surfaces render the same report. A node's backup can never count
// towards editor confirmations, even if it also has a legacy editor link.
export function VaultDeviceRows({ model, file, report, compact = false }: {
    model: AppModel; file: FileModel; report: ReturnType<typeof useVaultReport>; compact?: boolean;
}) {
    const { states, lastVersion, confirmed, ready, deviceProgress } = report;
    const { peers, backups, members, confirmedCount, total, confirmedBackups } = deviceProgress;
    const receipt = (peer: Receipt, nested = false) => <DeviceReceipt key={peer.key} model={model} file={file} peer={peer}
        row={nested ? undefined : compact ? 'compact' : 'full'} status={states.get(peer)}
        originalOwner={backups.length > 0 && peer.key === report.sharing?.source}
        lastVersion={lastVersion.get(peer)} confirmed={confirmed.includes(peer)} ready={ready} />;
    const editors = <>
        {peers.map(peer => receipt(peer))}
        {members.map(member => {
            const current = ready && member.version === 'same';
            const message = !ready ? t('Unsaved changes') : current ? t('Confirmed') :
                member.version === 'different' ? undefined : t('Waiting for vault confirmation');
            return <DeviceRow key={member.key} compact={compact} name={deviceName(member)} status={nodePresence(model, member.key)}
                icon={memberIcon(member.kind, member.reportedForm)} receipt={current ? 'confirmed' : 'waiting'}
                message={message ?? t('Last confirmation was for a different version')}>
                <ReceiptLine message={message} date={member.date} current={current} lastVersion={member.version} />
            </DeviceRow>;
        })}
    </>;
    const nodes = backups.map(({ node, peer }) => {
        const review = peer && states.get(peer) === 'review';
        const state = review ? 'review' : backupConfirmed(node.backup) ? 'confirmed' :
            node.backup === 'sending' ? 'syncing' : node.backup === 'failed' ? 'failed' : 'waiting';
        const label = backupLabel(node.backup);
        return <DeviceRow key={node.key} compact={compact} name={node.name} status={node.status} icon="server"
            backup={node.backup} receipt={state} message={review ? t('Review changes in the vault') : label}>
            <small>{label}</small>
            {peer && receipt(peer, true)}
        </DeviceRow>;
    });
    const owner = report.inactiveOwner;
    const presenceRow = (member: MemberReceipt, original?: Receipt) => {
        const status = nodePresence(model, member.key);
        const name = deviceName(member);
        return <div key={member.key} class="vault-device-row" data-presence={status}>
            <Icon name={memberIcon(member.kind, member.reportedForm)} size={16} />
            <strong>{original ? t('Original owner · {}', name) : name}</strong>
            <span class="vault-device-presence">{statusLabel(status)}</span>
            {original?.confirmed && <ReceiptLine message={undefined} date={confirmationDate(original.confirmed)}
                current={false} lastVersion={lastVersion.get(original)} />}
        </div>;
    };
    const presenceRows = <>
        {report.presenceOnly.map(member => presenceRow(member))}
        {owner && presenceRow(owner, owner)}
    </>;
    if (compact) return <>
        <ReceiptGroup title={t('Sync')} count={confirmedCount} total={total}>{editors}</ReceiptGroup>
        <ReceiptGroup title={t('Backup')} count={confirmedBackups} total={backups.length}>{nodes}</ReceiptGroup>
        {(owner || report.presenceOnly.length > 0) &&
            <div class="vault-receipts" role="group" aria-label={t('Device status')}>
                <h3>{t('Device status')}</h3>
                {presenceRows}
            </div>}
    </>;
    return <>
        {editors}
        {report.confirmations && backups.length > 1 && <small role="status">{report.backupConfirmations}</small>}
        {nodes}
        {presenceRows}
    </>;
}

type VaultReport = ReturnType<typeof useVaultReport>;

// A completed backup and a completed exchange are separate facts. The
// one-icon navigation view surfaces the most important outstanding work.
function summarize(model: AppModel, report: VaultReport) {
    const { nodes, states, waiting, review, deviceProgress } = report;
    const { total, confirmedCount, confirmedBackups, members, peers } = deviceProgress;
    const editing = [...states].filter(([peer]) => peer !== report.inactiveOwner).map(([, state]) => state);
    const editors = review ? 'review' : editing.includes('failed') ? 'failed' :
        editing.includes('syncing') ? 'syncing' : total && confirmedCount === total ? 'confirmed' : 'waiting';
    const backup = nodes.some(node => node.backup === 'failed') ? 'failed' :
        nodes.some(node => node.backup === 'sending') ? 'syncing' :
        confirmedBackups === nodes.length ? 'confirmed' : 'waiting';
    const absent = total > 0 && !nodes.length && !members.length && waiting &&
        !peers.some(peer => nodePresence(model, peer.key) === 'online');
    const status = total || review ? editors : backup;
    const label = review ? t('Mesh · Review changes') : absent && editors === 'waiting' ? t('Mesh · Waiting for device') :
        report.confirmations ?? report.backupConfirmations;
    const priorities: ConnectionState[] = ['review', 'failed', 'syncing', 'waiting', 'confirmed'];
    const overall = priorities.find(value => value === status || value === backup)!;
    const owner = report.inactiveOwner;
    const accessible = [label, total && report.backupConfirmations,
        owner && t('Original owner · {}', statusLabel(nodePresence(model, owner.key)))].filter(Boolean).join(' · ');
    const indicator: SyncIndicator | undefined = report.error ? { status: 'failed', label: report.error } :
        label ? { label: accessible, status: overall } : undefined;
    return { status, backup, label, indicator } as const;
}

function StorageSummary({ report }: { report: VaultReport }) {
    const { hasStorage, queued, storage } = report;
    if (!hasStorage) return null;
    const receipts = storage && t('Storage receipts for this version · {} of {}',
        String(storage.confirmed), String(storage.total));
    const text = queued ? t('Queued uploads · {}', String(queued)) : receipts ?? t('Storage destination selected');
    return <small class="vault-storage" role="status" title={queued ? receipts ?? text : text}>{text}</small>;
}

function VaultStatus({ model, file, active, onIndicator, onOpen }: SyncStatusProps) {
    const [anchor, setAnchor] = useState<HTMLButtonElement>();
    const report = useVaultReport(model, file);
    const { direction, description, received, nodes, review, deviceProgress: { total, confirmedCount, confirmedBackups } } = report;
    const { status, backup, label, indicator } = summarize(model, report);
    useLayoutEffect(() => {
        onIndicator(file, indicator);
    }, [file, onIndicator, indicator?.status, indicator?.label]);
    useLayoutEffect(() => () => onIndicator(file, undefined), [file, onIndicator]);
    useLayoutEffect(() => {
        if (!active || !label || report.error) setAnchor(undefined);
    }, [active, label, report.error]);
    if (!active) return null;
    if (report.error) return <small class="vault-report-error" role="status">{report.error}</small>;

    const badge = direction && <span class="vault-share" data-direction={received ? 'in' : 'out'}
        title={description}>{direction}</span>;
    const storage = <StorageSummary report={report} />;
    if (!label || !indicator) return <>{badge}{storage}</>;
    const backupText = backup === 'failed' ? t('Backup failed') : backup === 'syncing' ? t('Backing up…') :
        backup === 'confirmed' ? t('Backed up') : t('Backup pending');
    const accessible = [indicator.label, direction].filter(Boolean).join(' · ');
    const open = (section: 'sharing' | 'history') => {
        if (!anchor) return;
        setAnchor(undefined);
        onOpen?.(anchor, { fileId: file.id, section });
    };
    return <>
        <button type="button" class="vault-p2p" data-status={status} aria-haspopup="dialog"
            aria-expanded={!!anchor} title={label} aria-label={accessible} onClick={event => setAnchor(event.currentTarget)}>
            {(!!total || review) && <span class="vault-p2p__editors" data-status={status}>
                <Icon name={status === 'waiting' ? 'sync-alt' : syncStatusIcons[status]} size={14} />
                {review ? t('Review changes') : status === 'failed' ? t('Sync failed') :
                    status === 'syncing' ? t('Syncing…') : `Mesh ${confirmedCount}/${total}`}
            </span>}
            {!!nodes.length && <span class="vault-p2p__backup" data-status={backup} title={backupText}>
                <Icon name="server" size={15} />
                <span>{nodes.length > 1 ? `${confirmedBackups}/${nodes.length}` : backupText}</span>
                <Icon name={syncStatusIcons[backup]} size={13} />
            </span>}
            <Icon name="chevron-down" size={12} />
        </button>
        {storage}
        {anchor && <AnchoredDialog anchor={anchor} label={t('Mesh')} className="vault-mesh-panel"
            onClose={() => setAnchor(undefined)}>
            <header>
                <div><h2>{vaultDisplayName(model, file)}</h2>{badge}</div>
                <button type="button" class="round" aria-label={t('Close')} onClick={() => setAnchor(undefined)}>
                    <Icon name="times" />
                </button>
            </header>
            <VaultDeviceRows model={model} file={file} report={report} compact />
            {onOpen && <div class="vault-mesh-panel__actions">
                {!file.created && <button type="button" onClick={() => open('history')}>
                    <Icon name="clock" />{t('Version history')}
                </button>}
                <button type="button" onClick={() => open('sharing')}>
                    <Icon name="cog" />{t('Sharing settings')}
                </button>
            </div>}
            <PauseVaultSync model={model} file={file} />
        </AnchoredDialog>}
    </>;
}

export function VaultDeviceStatus(props: SyncStatusProps) {
    return eligible(props.model, props.file) ? <VaultStatus key={props.file.id} {...props} /> : null;
}
