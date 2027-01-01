import { vaultDisplayName } from 'app/vault-location';
import { download } from './download';
import { useContext, useEffect, useId, useRef, useState } from 'preact/hooks';
import { DeviceSetup } from './device-setup';
import { NetworkDiagnostics } from './network-diagnostics';
import { ConflictHistory } from './conflict-history';
import { LocalVersionHistory } from './local-version-history';
import { useWithdrawnCopies } from './withdrawn-copies';
import { WithdrawnVaults } from './withdrawn-vaults';
import { LeaveNetwork } from './leave-network';
import { HistoryCatalog } from './history-catalog';
import { ConnectionStatus, RelayOnly, TurnSettings } from './turn-settings';
import { useLinkedFileName } from 'app/database-details';
import { linkedFilePermission, linkedFileStorage } from '@keewebx/linked-local-file/contract';
import { getSessionAccess } from 'comp/app/session-access';
import { isStandalone } from 'comp/browser/standalone';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { OpenVault, type BrowserDirectoryState, type BrowserPairAction, type SyncSettingsProps, type SyncVaultTarget } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { allowed, clean, eligible, ownsVault, recoveryGuard } from './host';
import { useDeviceDirectory } from './use-device-directory';
import { runtime } from './runtime';
import { suggestedDiscoveryRelay } from '@keewebx/p2p/transport';
import { defaultNetwork, parseServices, serviceFields } from './services';
import { canCreateMeshWithBackup, type Device, type DeviceDirectory, state } from './store';
import { Icon } from 'ui-kit/mark';
import { Card, IconTile, Switch } from 'ui-kit/components';
import { Members, ThisDevice } from './members';
import { HeadlessInfo } from './headless-info';
import { NetworkOwner, NetworkManagement, OwnerChoice, OwnershipNotice } from './ownership-ui';
import { JoinRequests, joinRequestView } from './join-requests';
import { MeshTabs, type MeshTab } from './mesh-tabs';
import { DeviceCatalog, DeviceVaults, ReviewSharing, sharingReviews, useListings, VaultOffers, VaultSharing, type Listings } from './shared-vaults';
import { selfName } from './device-name';
import { deviceName } from './member-presence';
import { DeviceReceipt, VaultDeviceRows, useStorageTargets, useVaultReport } from './vault-status';
import { PauseVaultSync } from './vault-sync-method';
import type { StorageTarget } from './revisions/destinations';
import './settings.css';
import './device-setup.css';

type Props = { model: AppModel; file: FileModel };

function StorageStatus({ model, file, report }: Props & { report: ReturnType<typeof useVaultReport> }) {
    return <>
        {report.queued !== undefined && <small role="status">
            {t('Queued uploads · {}', String(report.queued))}
        </small>}
        {report.storage && <small role="status">
            {t('Storage receipts for this version · {} of {}', String(report.storage.confirmed), String(report.storage.total))}
        </small>}
        {report.hasStorage && <PauseVaultSync model={model} file={file} />}
    </>;
}

function LinkedQueue({ model, file }: Props) {
    const report = useVaultReport(model, file);
    return <>
        <StorageStatus model={model} file={file} report={report} />
        {report.error && <p role="alert">{report.error}</p>}
    </>;
}

type VaultProps = Props & {
    autofill?: SyncSettingsProps['autofill'];
    defaultOpen: boolean;
    initialSection?: SyncVaultTarget['section'];
    listings: Listings;
    list: Device[]; offline: boolean; register: ReturnType<typeof useStorageTargets>['register'];
};

function SyncVault({ model, file, list, offline, register, listings, initialSection, defaultOpen, autofill }: VaultProps) {
    const [section, setSection] = useState<VaultProps['initialSection']>(initialSection ?? (defaultOpen ? 'sharing' : undefined));
    const expanded = section !== undefined;
    const heading = useRef<HTMLHeadingElement>(null);
    const descriptionId = useId();
    const history = useRef<HTMLElement>(null);
    const focusPending = useRef(!!initialSection);
    const sync = runtime(model);
    const [error, setError] = useState(false);
    const [updating, setUpdating] = useState(false);
    const report = useVaultReport(model, file, register);
    const { selected, synced, confirmed, ready, sharing } = report;
    // Let the initial receipts settle before revealing the destination. Later
    // heartbeat, scroll and tab changes must never take focus back from the user.
    const loaded = !!sharing || !!report.error;
    useEffect(() => {
        if (!focusPending.current || !loaded) return;
        focusPending.current = false;
        const target = history.current ?? heading.current;
        if (!target?.getClientRects().length || document.activeElement?.matches('button, input, select, textarea, summary, a')) return;
        target.scrollIntoView({ block: 'start' });
        target.focus({ preventScroll: true });
    }, [loaded]);
    const label = vaultDisplayName(model, file);
    const targets = list.flatMap(device => {
        const target = sharing?.targets?.get(device.key);
        return target ? [{ device, target }] : [];
    });
    async function changeTarget(device: Device, target: StorageTarget) {
        if (updating) return;
        if (target.selected && !confirm(t('Stop sending new versions of {} to {}?', label, deviceName(device)) + '\n\n' +
            t('This cancels pending uploads and clears local receipts for this destination. Saved copies and history are kept.'))) return;
        setUpdating(true);
        setError(false);
        try { await sync.changeStorageTarget(file, device, target); }
        catch { setError(true); }
        finally { setUpdating(false); }
    }
    async function downloadPrevious() {
        try {
            const access = getSessionAccess(model), epoch = access.epoch;
            const current = recoveryGuard(model, file, () => access.assertOpen(epoch));
            const record = await state(file.id);
            current();
            if (!record.previous) throw Error('missing previous copy');
            download(label + '-previous.kdbx', record.previous);
        } catch { setError(true); }
    }
    const links = sharing && list.map(device => {
        const peer = report.peers.find(p => p.key === device.key);
        const checked = !!peer && selected.includes(peer);
        if (device.kind === 'headless' && !checked) return null;
        if (sharing.targets?.has(device.key) && !checked) return null;
        // A signed editor is managed by the vault owner, never a manual link.
        if (peer?.editor || (report.received && sharing.source !== device.key && !checked)) return null;
        if (checked && sharing.linked.has(device.key)) return null;
        const status = peer && report.states.get(peer);
        return <label class="cardlist__row" key={device.key}>
            <span>{deviceName(device)}
                {peer && !checked && <DeviceReceipt model={model} file={file} peer={peer} status={status}
                    lastVersion={report.lastVersion.get(peer)} confirmed={confirmed.includes(peer)} ready={ready} />}
            </span>
            <input type="checkbox" aria-label={t('Sync {} with {}', label, deviceName(device))}
                disabled={!checked && (offline || !clean(model, file) || !sync.config.enabled)}
                checked={checked} onChange={event => {
                    const enabled = event.currentTarget.checked;
                    event.currentTarget.checked = checked;
                    setError(false);
                    void sync.share(file, device, enabled).catch(() => setError(true));
                }} />
        </label>;
    }).filter(Boolean);
    const source = report.received && list.find(device => device.key === sharing?.source);
    const owner = report.received ? (source ? deviceName(source) : t('Unknown owner')) :
        selfName() + ' (' + t('This device') + ')';
    // Importing consumes the offer. The saved source and its active grant
    // still identify this copy without opening another catalog.
    const here = selected.some(peer => peer.key === source?.key) ||
        listings.some(({ view }) => view?.available.some(offer => view.matches.get(offer.id) === file));
    const { total, confirmedBackups, members } = report.deviceProgress;
    const backupConfirmed = !report.received && !report.review && report.nodes.length > 0 && confirmedBackups === report.nodes.length;
    const mixed = total > 0 && (report.nodes.length > 0 || members.length > 0 || selected.some(peer => peer.editor));
    const summary = !expanded && sharing && sharing.names.length > 1 && !report.received ?
        t('{} · {} devices', report.direction, String(sharing.names.length)) : report.description;
    const subtitle = report.received ? t('Original owner · {}', owner) :
        backupConfirmed && !mixed ? t('Backup confirmed for this version') :
            summary || (report.current && sharing && !selected.length && !report.hasStorage ? t('Not shared') : '');
    return <section class="kx-card device-sync__vault" aria-label={label} data-compact={!expanded || undefined}
        data-share={report.direction ? report.received ? 'in' : 'out' : undefined}>
        <h3 ref={heading} tabIndex={-1} aria-label={label}>
            <button class="mesh-vault-toggle" type="button" aria-label={t('Vault settings')} title={t('Vault settings')}
                aria-expanded={expanded}
                aria-describedby={descriptionId}
                onClick={() => setSection(expanded ? undefined : 'sharing')}>
                <IconTile name="database" size={20} />
                <span id={descriptionId} class="mesh-vault-label">{label}
                    {subtitle && <small class={report.received ? 'vault-owner' : 'mesh-vault-state'}
                        data-confirmed={(!mixed && backupConfirmed) || undefined}>{subtitle}</small>}
                    {!expanded && (report.review || report.confirmations) && <small>
                        {report.review ? t('Mesh · Review changes') : report.confirmations}
                    </small>}
                </span>
                <span class="mesh-vault-action" aria-hidden="true">
                    <Icon name="gear" size={18} />
                </span>
            </button>
        </h3>
        {sync.config.enabled && sharing && <VaultSharing model={model} file={file} listings={listings}
            list={list} sharing={sharing} offline={offline} compact={!expanded} />}
        {sync.config.enabled && autofill?.({ file, readOnly: !!report.received || !ownsVault(model, file), compact: !expanded })}
        {expanded && <>
            {here && <small class="muted">{t('Already here. Manage sync below.')}</small>}
            {!report.received && <small class="vault-owner">{t('Original owner · {}', owner)}</small>}
            {report.description && !report.received && !mixed && backupConfirmed && <small class="muted">{report.description}</small>}
            {report.current && sharing && !selected.length && !report.nodes.length && report.queued === undefined &&
                <small class="muted">{t('Browser storage · Mesh off')}</small>}
            {report.review ? <small role="status">{t('Mesh · Review changes')}</small> : sharing && total > 0 &&
                <small role="status">{mixed ? report.confirmations :
                    t('{} selected · {} synced before · {} confirmed this version', String(selected.length), String(synced), String(confirmed.length))}</small>}
            {!total && (report.nodes.length > 1 || report.inactiveOwner) && <small role="status">{report.backupConfirmations}</small>}
            <StorageStatus model={model} file={file} report={report} />
            <VaultDeviceRows model={model} file={file} report={report} />
            {report.current && total > 0 && !mixed && <small class="muted">
                {t('Saved locally · Awaiting confirmation on {} · Review needed on {}',
                    String(report.awaiting), String(report.reviewCount))}
            </small>}
            {report.current && report.review && <small class="muted">
                {report.branchCount === undefined ? t('Unmerged version count unavailable') :
                    t('Distinct unmerged versions · {}', String(report.branchCount))}
            </small>}
            {!ready && !report.missing && <p>{t('Save changes in browser storage before syncing.')}</p>}
            {links && links.length > 0 && <details class="vault-links">
                <summary>{t('Link existing copies')}</summary>
                <small class="muted">{t('For copies added separately, turn on sync on both devices.')}</small>
                {links}
            </details>}
            {targets.length > 0 && <div class="device-sync__destinations" role="group" aria-label={t('Storage destinations')}>
                <strong>{t('Storage destinations')}</strong>
                <small class="muted">{t('Send new versions when you save. These devices do not send edits back.')}</small>
                {targets.map(({ device, target }) => <label class="cardlist__row" key={device.key}>
                    <span>{deviceName(device)}</span>
                    <input type="checkbox" aria-label={t('Send new versions of {} to {}', label, deviceName(device))}
                        disabled={updating || (!target.selected && (!report.current || !sync.config.enabled || !clean(model, file)))}
                        checked={!!target.selected} onChange={event => {
                            event.currentTarget.checked = !!target.selected;
                            void changeTarget(device, target);
                        }} />
                </label>)}
            </div>}
            {report.previous && <button type="button" class="link" onClick={() => void downloadPrevious()}>
                {t('Download previous encrypted copy')}
            </button>}
            {!report.missing && !file.created && <LocalVersionHistory model={model} file={file}
                initialFocus={section === 'history' ? history : undefined}
                devices={list} shared={!!report.received || selected.length > 0 || report.nodes.length > 0} />}
            {!report.missing && <ConflictHistory model={model} file={file} revision={sync.receiptVersion(file)} />}
        </>}
        {(report.error || error) && <p role="alert">{report.error || t('Could not update sync data. Check browser storage and try again.')}</p>}
    </section>;
}

function ExistingStorage({ model, file, onManageLocalFile }: Props & { onManageLocalFile(): void }) {
    const name = useLinkedFileName(file);
    const label = vaultDisplayName(model, file);
    return <section class="kx-card device-sync__vault">
        <h3><IconTile name={file.storage === 'webdav' ? 'cloud' : 'file-lock'} size={20} />{label}</h3>
        {file.storage === 'webdav' ? <p>{t('Sync method · WebDAV')}</p> : <>
            <p>{t('Linked local file')} · {name || t('Selected local KDBX file')}</p>
            {file.syncError === linkedFilePermission && <p role="status">{t('Allow file access')}</p>}
            <small class="muted">{t('Unlink this file to use Mesh. Your browser copy and the file on disk are kept.')}</small>
            <button type="button" class="link" onClick={onManageLocalFile}>{t('Manage linked file')}</button>
            <LinkedQueue model={model} file={file} />
        </>}
    </section>;
}

function LegacyDevices({ directory, enabled, draft, create }: {
    directory: DeviceDirectory; enabled: boolean; draft: boolean; create(): Promise<void>;
}) {
    const [status, setStatus] = useState<'ready' | 'creating' | 'failed'>('ready');
    const ownerHint = useId();
    const title = <strong>{t('Device Sync · Deprecated')}</strong>;
    if (!canCreateMeshWithBackup(directory)) return <div class="device-sync__role">
        {title}
        <small class="muted">{t('Existing devices can still sync outside Mesh. Adding a device requires a new network.')}</small>
    </div>;
    const createMesh = async () => {
        if (status === 'creating') return;
        setStatus('creating');
        try { await create(); }
        catch { setStatus('failed'); }
    };
    return <div class="device-sync__role device-sync__upgrade">
        {title}
        <OwnerChoice id={ownerHint} />
        <small class="muted">{t('Only this device will stay linked to your existing Headless backup.')}</small>
        <button type="button" class="pill pill--primary" disabled={!enabled || draft || status === 'creating'}
            aria-describedby={ownerHint} onClick={() => void createMesh()}>{t('Create Mesh to invite devices')}</button>
        {!enabled && <small>{t('Enable device sync to invite another device.')}</small>}
        {enabled && draft && <small>{t('Save your changes in Settings before adding a device.')}</small>}
        {status === 'failed' && <small role="alert">{t('Could not create the Mesh. Check your saved devices and try again.')}</small>}
    </div>;
}

function DeviceListHelp({ retry, refreshing }: { retry(): Promise<void>; refreshing: boolean }) {
    return <Card class="device-sync__empty">
        <small class="muted" role="status">{t('No other devices in this browser profile.')}</small>
        <details class="device-sync__help">
            <summary>{t('Missing a device?')}<Icon name="chevron" /></summary>
            {location.host && <p>{isStandalone() ? t('Installed app on {}', location.host) : t('Browser tab on {}', location.host)}</p>}
            <p>{t('Use the same site and browser profile where you added your devices. A Home Screen app can keep a separate device list.')}</p>
            <button class="pill" type="button" onClick={retry} disabled={refreshing}>
                {refreshing ? t('Refreshing…') : t('Check saved devices again')}
            </button>
        </details>
    </Card>;
}

export function MeshSettings({ model, onManageLocalFile, versionLabel, target, autofill, connectOptIn }: SyncSettingsProps) {
    const [deviceBusy, setSetupBusy] = useState(false);
    // Directory refresh can remount DeviceSetup after a background transition.
    // Keep the chosen screen, never its camera, invitation or approval.
    const [joining, setJoining] = useState(false);
    const [browserPair, registerPairing] = useState<BrowserPairAction>();
    const [browsers, setBrowsers] = useState<BrowserDirectoryState>();
    const [connectBusy, setConnectBusy] = useState(false);
    const setupBusy = deviceBusy || connectBusy;
    const [tab, setTab] = useState<MeshTab>(target ? 'vaults' : 'devices');
    const connectionHeading = useRef<HTMLHeadingElement>(null);
    function showConnectionSettings() {
        setTab('settings');
        requestAnimationFrame(() => {
            connectionHeading.current?.focus({ preventScroll: true });
            connectionHeading.current?.scrollIntoView({ block: 'center' });
        });
    }
    const sync = runtime(model);
    const openVault = useContext(OpenVault);
    const { canManageDevices, lastAdded, added, removed, list, failed, loading, retry, network: membership,
        rosterVersion, pendingOwnership, refreshing } = useDeviceDirectory(model);
    const [, repaint] = useState(0);
    const { register, selectedVaults, access } = useStorageTargets();
    const [offline, setOffline] = useState(navigator.onLine === false);
    useEffect(() => {
        const update = () => setOffline(navigator.onLine === false);
        window.addEventListener('online', update);
        window.addEventListener('offline', update);
        return () => {
            window.removeEventListener('online', update);
            window.removeEventListener('offline', update);
        };
    }, []);
    const { listings, publish } = useListings(list);
    const [expanded, expand] = useState<boolean>();
    const member = membership?.phase === 'joined' && membership.role === 'member';
    const browse = expanded ?? ((!target && (list.length === 1 || member)) || !!lastAdded);
    const [showSuccess, setShowSuccess] = useState(false);
    const latestDevice = lastAdded && list.find(device => device.key === lastAdded.key && device.secret === lastAdded.secret);
    const [error, setError] = useState(false);
    const { enabled, network } = sync.config;
    useEffect(() => {
        // A delegated invitation can finish through a later directory update
        // without an onAdded callback on the joining device.
        if (enabled && joining && member) setShowSuccess(true);
        if (!enabled || membership?.phase === 'joined') setJoining(false);
    }, [enabled, joining, member, membership?.phase]);
    const grant = sync.turn;
    const stopTurn = () => sync.directOnly();
    const [networkOpen, setNetworkOpen] = useState(false);
    const [draft, setDraft] = useState<ReturnType<typeof serviceFields> & { preset?: boolean }>();
    const fields = draft ?? serviceFields(network);
    useEffect(() => sync.subscribe(() => repaint(n => n + 1)), [sync]);
    const [saved, setSaved] = useState(false);
    const suggestedRelay = enabled && canManageDevices && !draft && !grant && !setupBusy && !sync.deviceSetupActive &&
        suggestedDiscoveryRelay(network);
    function editServices(next: ReturnType<typeof serviceFields>, preset = false) {
        const current = serviceFields(network);
        setDraft(next.relays === current.relays && next.stun === current.stun &&
            !(preset && sync.config.discoverySource === 'custom') ? undefined : { ...next, preset });
        setSaved(false);
        setError(false);
    }
    // Enabling applies the visible draft. Pausing must work even with invalid addresses.
    function configure(on: boolean, changes = on ? draft : undefined) {
        try {
            sync.configure(on, changes ? parseServices(changes) : network,
                changes ? (changes.preset ? 'default' : 'custom') : undefined);
            if (changes) setDraft(undefined);
            setSaved(!!changes);
            setError(false);
        } catch { setSaved(false); setError(true); repaint(n => n + 1); }
    }
    const settingsError = error && <p role="alert">{t('Check the server addresses and browser storage.')}</p>;
    const withdrawn = useWithdrawnCopies(model);
    const recovery = withdrawn.error ? <small role="alert">{t('Could not check received vaults. Check browser storage and try again.')}</small> :
        withdrawn.ids.size > 0 && <WithdrawnVaults model={model} ids={withdrawn.ids} />;
    const owner = membership?.role === 'owner';
    const legacy = membership?.role === 'legacy';
    const networkOwner = list.find(device => device.key === membership?.ownerKey);
    const leaving = membership?.phase === 'leaving';
    const requests = enabled && joinRequestView(sync.joinRequests);
    const showSetup = !failed && !loading && (!requests || requests.canStart);
    const canSetup = showSetup && !!membership && !legacy && !leaving;
    const awaitingOwner = !leaving && (pendingOwnership || sync.peerSessions.ownership.state?.kind === 'accepted');
    const leave = !awaitingOwner && membership && membership.phase !== 'detached' && <LeaveNetwork model={model} owner={owner}
        leaving={leaving} onDone={retry}
        onLeave={() => sync.leaveNetwork({ network: membership, devices: list })} />;
    const files = model.files.filter(file => file.active && !file.demo && !withdrawn.ids.has(file.id) &&
        !(withdrawn.loading && model.fileInfos.get(file.id)?.shareSource) &&
        (eligible(model, file) || file.storage === 'webdav' || file.storage === linkedFileStorage));
    const networkAutofill = canManageDevices && enabled && !draft && !awaitingOwner &&
        membership?.phase === 'joined' ? autofill : undefined;
    const restricted = networkAutofill ? browsers : undefined;
    const reviews = enabled && canManageDevices && membership?.phase === 'joined' && !awaitingOwner
        ? sharingReviews(model, files, list, listings, access) : new Map<Device, FileModel[]>();
    const reviewNeeded = reviews.size > 0;
    function viewVaults() {
        setShowSuccess(false);
        expand(true);
        setTab('vaults');
    }
    // Keep a single setup session mounted as the first member appears.
    // Expanding the list, opening a vault or receiving a heartbeat must not restart it.
    const devices = canManageDevices && <>
        {requests && !loading && !failed && <JoinRequests view={requests} list={list} />}
        <Card class="device-sync__summary">
            {failed ? <p role="alert">{t('Could not read the device list from browser storage.')}
                {' '}<button class="link" type="button" onClick={retry} disabled={refreshing}>
                    {refreshing ? t('Refreshing…') : t('Try again')}
                </button>
            </p> : !membership && (loading || list.length > 0) ? <small role="status">{t('Loading…')}</small> :
                legacy ? showSetup && <LegacyDevices directory={{ network: membership, devices: list }} enabled={enabled}
                    draft={!!draft} create={() => sync.createNetwork({ network: membership, devices: list })} /> :
                membership?.phase === 'joined' && <NetworkOwner owner={owner} device={networkOwner} enabled={enabled} />}
            {list.length > 0 && !failed && <button type="button" class="pill" title={t('Check saved devices again')}
                disabled={setupBusy || refreshing} aria-busy={refreshing} onClick={retry}>
                <Icon name="sync-alt" size={16} /> {refreshing ? t('Refreshing…') : t('Refresh')}
            </button>}
            {enabled && draft && canSetup &&
                <small role="status">{t('Save your changes in Settings before adding a device.')}</small>}
            {!connectBusy && enabled && !draft && (sync.deviceSetupActive || canSetup) &&
                <DeviceSetup model={model} role={owner ? 'owner' : membership?.role === 'member' ? 'member' : 'detached'}
                    joining={joining} setJoining={setJoining}
                    connectOptIn={owner && !awaitingOwner ? connectOptIn : undefined}
                    browser={owner && autofill && !awaitingOwner ? browserPair : undefined}
                    onCreate={() => sync.createNetwork()} onSettings={showConnectionSettings}
                    onBusy={setSetupBusy} onStart={() => setShowSuccess(false)}
                    onAdded={device => { added(device); setShowSuccess(true); }} />}
        </Card>
        {showSuccess && (latestDevice || member) && enabled &&
            <p class="device-sync__added" role="status"><Icon name="check" size={18} />
                {latestDevice && <span>{t('Added {}', deviceName(latestDevice))}</span>}
                {member && <span>{t('Joined the network.')}</span>}
            </p>}
        {!setupBusy && (reviewNeeded || (showSuccess && (latestDevice || member) && enabled && openVault)) &&
            <button type="button" class="link mesh-sharing-link" onClick={viewVaults}>
                {reviewNeeded ? t('Review vault sharing') : member ? t('View shared vaults') : t('Manage vault sharing')}
            </button>}
        <Members model={model} list={list} browsers={restricted}
            canAdmitBackup={owner && canSetup && enabled && !draft && !setupBusy && !awaitingOwner}
            owner={owner || legacy} ownerKey={networkOwner?.key} justAdded={!!(latestDevice && showSuccess)}
            version={device => sync.peerSessions.version(device)} meshVersion={device => sync.peerSessions.meshVersion(device)}
            rosterVersion={rosterVersion}
            vaultDetails={enabled && !draft && !setupBusy && !failed && !awaitingOwner ? device =>
                <DeviceVaults model={model} files={files} device={device} access={access} manage={viewVaults} /> : undefined}
            selectedVaults={selectedVaults} failed={() => setError(true)} removed={removed}>
            {networkAutofill?.({ directory: setBrowsers, busy: setConnectBusy, registerPairing, suspended: deviceBusy,
                vaults: files.filter(file => !file.storage).map(file => ({ file, owned: ownsVault(model, file) })) })}
        </Members>
    </>;
    if (leaving) return <div class="device-sync">{recovery}{leave}</div>;
    const catalogs = enabled && canManageDevices && openVault && list.map(device =>
        <DeviceCatalog key={device.key} model={model} device={device} receive={openVault} publish={publish} />);
    const toggle = <div class="device-sync__network-header">
        {/* Cancelling setup and permanently pausing sync are separate actions. */}
        <Switch class="device-sync__toggle" name={t('Enable device sync')} checked={enabled}
            disabled={setupBusy || (!enabled && !allowed(model))} onChange={on => {
                configure(on);
                return sync.config.enabled;
            }} />
        {sync.temporaryPause ? <p role="alert">{t('Sync is paused only in this tab. Browser storage is blocked, so sync may resume on reload.')}</p> :
            !enabled && list.length > 0 && <small role="status" class="muted">{t('Sync is paused. Your device list is saved.')}</small>}
        {suggestedRelay && <small class="muted">
            {t('This browser uses an older discovery list. An additional relay can help devices find each other.')}
            {' '}<button type="button" class="link" onClick={() => configure(true,
                serviceFields({ ...network, relays: [...network.relays, suggestedRelay] }))}>
                {t('Add {}', new URL(suggestedRelay).hostname)}
            </button>
        </small>}
        {draft && !networkOpen && <small role="status">{t('Save your changes to use these settings for sync.')}</small>}
    </div>;
    const directory = <>
        {!enabled && canManageDevices && canSetup && !list.length && <p class="muted">
            <strong>{t('Mesh (Beta)')}</strong>{' '}
            {t('Devices connect directly by default. Scan a QR code or import an invitation, then choose which vaults to sync.')}
        </p>}
        {devices}
        {canManageDevices && showSetup && !list.length && !restricted?.paired && !restricted?.pairing &&
            !restricted?.unavailable && <DeviceListHelp retry={retry} refreshing={refreshing} />}
        {!canManageDevices && <p>{t('Device setup is unavailable in this session.')}</p>}
    </>;
    const settings = <>
        {enabled && canManageDevices && <ThisDevice model={model} />}
        <h3 ref={connectionHeading} tabIndex={-1} class="mesh-section-title">{t('Connection settings')}</h3>
        <Card class="device-sync__connections">
            {enabled && <ConnectionStatus grant={grant} stop={stopTurn} />}
            <details key="network" class="device-sync__network" onToggle={e => setNetworkOpen(e.currentTarget.open)}>
                <summary><Icon name="wifi" size={20} />{t('Advanced settings')}<Icon name="chevron" /></summary>
                {networkOpen && enabled && canManageDevices && <RelayOnly network={network}
                    disabled={!!draft || setupBusy || sync.deviceSetupActive} select={only => {
                        try { sync.setRelayOnly(only); setError(false); }
                        catch { setError(true); }
                    }} />}
                <p><strong>{t('Discovery relays and STUN servers never receive your vault or master password.')}</strong></p>
                <small class="muted">{t('Nostr relays exchange encrypted connection details. STUN helps devices connect directly. Both can see your IP address and connection times. A directly connected device may also see your IP address.')}</small>
                {networkOpen && enabled && canManageDevices && !draft && <TurnSettings grant={grant} session={getSessionAccess(model)}
                    allow={input => sync.allowTurn(input)} stop={stopTurn} />}
                <p>{t('Devices need at least one Nostr relay in common. Leave STUN blank for local networks. A direct connection may not work on every network.')}</p>
                <label>{t('Device discovery relays (wss://)')}<textarea rows={3} value={fields.relays}
                    onInput={e => editServices({ ...fields, relays: e.currentTarget.value })} /></label>
                <label>{t('STUN servers (stun:)')}<textarea rows={2} value={fields.stun}
                    onInput={e => editServices({ ...fields, stun: e.currentTarget.value })} /></label>
                {draft && error ? settingsError : <small class="device-sync__save-status" role="status">
                    {draft ? t('Unsaved changes') : saved && <><Icon name="check" size={16} />{t('Connection settings saved')}</>}
                </small>}
                <div class="device-sync__actions">
                    <button type="button" class="pill pill--primary" disabled={!draft} onClick={e => {
                        const button = e.currentTarget;
                        configure(enabled, draft);
                        // Restoring the controls above the draft can push the confirmation off screen.
                        requestAnimationFrame(() => button.scrollIntoView({ block: 'center' }));
                    }}>
                        {t('Save connection settings')}
                    </button>
                    <button type="button" class="link" onClick={() => editServices(serviceFields(defaultNetwork()), true)}>
                        {t('Restore defaults')}
                    </button>
                </div>
            </details>
            <NetworkDiagnostics turnAllowed={!!grant} relays={network.relays} />
        </Card>
        {canManageDevices && membership?.phase === 'joined' && !legacy ?
            <NetworkManagement owner={owner} list={list} ownership={sync.peerSessions.ownership}
                available={enabled && !awaitingOwner && !setupBusy && !failed}>{leave}</NetworkManagement> : leave}
        <HeadlessInfo />
        <small class="muted">{t('Mesh (Beta)')} · {versionLabel}</small>
    </>;
    const vaults = <>
        {recovery}
        {Array.from(reviews, ([device, choices]) =>
            <ReviewSharing key={device.key + ':' + device.admission} model={model} device={device}
                files={choices} access={access} offline={offline} />)}
        {enabled && openVault && canManageDevices && <VaultOffers withdrawn={withdrawn.ids} model={model} listings={listings}
            member={member} offline={offline} browse={browse} toggle={expand} />}
        {!files.length && !(member && enabled && canManageDevices && openVault) &&
            <p class="muted">{t('Open a vault to manage sharing.')}</p>}
        {files.length > 0 && <div role="region" aria-label={t('Vaults')} class="mesh-vaults">
            <h3 class="mesh-section-title">{t('Open vaults')}</h3>
            {files.map(file => file.storage ?
                <ExistingStorage key={file.id} model={model} file={file} onManageLocalFile={onManageLocalFile} /> :
                <SyncVault autofill={tab === 'vaults' ? autofill : undefined} key={file.id} model={model} file={file} list={list} offline={offline}
                    defaultOpen={!target && files.length === 1}
                    initialSection={target?.fileId === file.id ? target.section : undefined}
                    register={register} listings={listings} />)}
        </div>}
        {/* Older branch repair spans vaults and can be needed before any local history exists. */}
        {tab === 'vaults' && enabled && canManageDevices && !draft && !setupBusy &&
            <HistoryCatalog model={model} devices={list} offline={offline} />}
    </>;
    return <div class="device-sync">
        {catalogs}
        {toggle}
        {canManageDevices && !leaving && <OwnershipNotice ownership={sync.peerSessions.ownership} list={list}
            pending={pendingOwnership} />}
        {!(draft && networkOpen) && settingsError}
        <MeshTabs setupBusy={setupBusy} selected={tab} onSelect={setTab}
            devices={<div class="mesh-overview">{directory}</div>}
            vaults={vaults} settings={settings} />
    </div>;
}
