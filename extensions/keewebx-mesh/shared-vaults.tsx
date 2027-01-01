import { vaultRoot } from 'app/vault-sync-host';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { Fragment } from 'preact';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { validName, type Offer, type ShareSource } from '@keewebx/sync/catalog';
import { groupDevices, isRosterMember, sameLink } from './device-groups';
import { matchOpenVaults } from './discovery';
import { prepareImport } from './enrollment';
import type { OfflineOffer } from './offline-vaults';
import type { CatalogSession } from './peer-catalogs';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from 'app/i18n';
import { IconTile } from 'ui-kit/components';
import { InlineHelp } from 'ui-kit/inline-help';
import { vaultDisplayName } from 'app/vault-location';
import { canAccessDevices, clean, eligible, ownsVault } from './host';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName } from './member-presence';
import type { VaultAccess } from './vault-status';

interface DeviceListing {
    device: Device;
    matches?: ReadonlyMap<string, FileModel | null>;
    view?: CatalogSession & { matches: ReadonlyMap<string, FileModel | null> };
    busy: boolean;
    error: boolean;
    request(offer: Offer): void;
    cancel(): void;
    receive(copy: ReceivedVault): void;
}

type Publish = (key: string, listing?: DeviceListing) => void;
export type Listings = readonly DeviceListing[];

// Describe only this vault owner's open, local grants. A received copy is
// not evidence of another recipient's access, even for the network owner.
export function DeviceVaults({ model, files, device, access, manage }: {
    model: AppModel; files: FileModel[]; device: Device; access: ReadonlyMap<FileModel, VaultAccess>; manage(): void;
}) {
    const local = files.filter(file => !file.storage && eligible(model, file) && ownsVault(model, file));
    const grants = local.flatMap(file => {
        const sharing = access.get(file);
        if (!sharing) return [];
        const modes: string[] = [];
        if (sharing.shared.has(device.key)) {
            modes.push(sharing.backups.has(device.key) ? t('Backup') :
                sharing.linked.has(device.key) ? t('Sync') : t('Copy'));
        }
        if (sharing.targets?.get(device.key)?.selected) modes.push(t('Storage'));
        return modes.length ? [<li key={file.id}><bdi>{vaultDisplayName(model, file)}</bdi> · {modes.join(' · ')}</li>] : [];
    });
    return <div class="mesh-client-vaults">
        <span>{t('Authorized vaults open here')}</span>
        {grants.length > 0 && <ul>{grants}</ul>}
        {!local.length ? <small class="muted">{t('Open a vault you own to check access.')}</small> :
            local.some(file => !access.has(file)) ? <small class="muted">{t('Some permissions are unavailable.')}</small> :
                !grants.length && <small class="muted">{t('None')}</small>}
        {local.length > 0 && <button type="button" class="link" onClick={manage}>{t('Manage vault sharing')}</button>}
    </div>;
}

// The original owner's offer ID is valid for either route. A local copy
// may have appeared while waiting for the bytes or matching open roots.
async function deliverCopy(model: AppModel, owner: Device, copy: ReceivedVault, current: () => boolean,
    receive: (copy: ReceivedVault) => void) {
    if (!current()) return;
    const { matches } = await matchOpenVaults(model, owner);
    const { id } = copy.source;
    if (current() && !matches.has(id) && !model.fileInfos.some(info => info.shareSource?.id === id)) receive(copy);
}

// One subscription per peer, irrespective of the number of vaults. The
// settings page can regroup listings without owning any of their sessions.
export function useListings(devices: Device[]) {
    const [byKey, setByKey] = useState(() => new Map<string, DeviceListing>());
    const publish = useCallback<Publish>((key, listing) => {
        setByKey(previous => {
            const next = new Map(previous);
            if (listing) next.set(key, listing);
            else next.delete(key);
            return next;
        });
    }, []);
    const listings = devices.flatMap(device => {
        const row = byKey.get(device.key);
        return row && row.device.secret === device.secret ? [{ ...row, device }] : [];
    });
    return { listings, publish };
}

export function DeviceCatalog({ model, device, receive, publish }: {
    model: AppModel; device: Device; publish: Publish;
    receive(copy: ReceivedVault): void;
}) {
    const sync = runtime(model);
    const [view, setView] = useState<CatalogSession>();
    const [selection, setSelection] = useState<{
        pairing: string; fileKey: string; matches: ReadonlyMap<string, FileModel | null>;
    }>();
    const local = selection?.pairing === device.secret ? selection : undefined;
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const opened = model.files.filter(file => eligible(model, file));
    const fileKey = JSON.stringify(opened.map(f => [f.id, vaultRoot(f)]));
    const matches = local?.fileKey === fileKey ? local.matches : undefined;
    const config = sync.config;
    const version = sync.catalogVersion();
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    // The host may replace its callback during a render while a copy is in flight.
    const receiver = useRef(receive);
    const requested = useRef<{ offer: Offer; source: ShareSource } | undefined>(undefined);
    useLayoutEffect(() => { receiver.current = receive; }, [receive]);
    useLayoutEffect(() => {
        let active = true;
        const current = () => active && sync.config === config && config.enabled && canAccessDevices(model) &&
            !document.hidden && navigator.onLine !== false && access.state === 'open' && access.isCurrent(epoch);
        const unsubscribe = sync.peerSessions.observe(device, {
            changed: setView,
            received(offer, bytes) {
                if (requested.current?.offer !== offer) return;
                const { source } = requested.current;
                requested.current = undefined;
                void deliverCopy(model, device, { source, name: offer.name, bytes }, current, copy => receiver.current(copy))
                    .catch(() => { if (current()) setError(true); });
            }
        });
        return () => {
            active = false;
            requested.current = undefined;
            unsubscribe();
        };
    }, [sync, device.key, device.secret, config, access, epoch]);

    useLayoutEffect(() => {
        let active = true;
        void matchOpenVaults(model, device).then(({ matches }) => {
            if (active) setSelection({ pairing: device.secret, fileKey, matches });
        }).catch(() => { if (active) setError(true); });
        return () => { active = false; };
    }, [model, device.key, device.secret, version, fileKey]);

    async function run(action: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setError(false);
        try { await action(); }
        catch { setError(true); }
        finally { setBusy(false); }
    }
    useLayoutEffect(() => {
        publish(device.key, {
            device, matches, view: view && matches ? { ...view, matches } : undefined,
            busy, error,
            receive: copy => receiver.current(copy),
            request: offer => {
                if (view) void run(async () => {
                    const source = await prepareImport(device, offer.id);
                    requested.current = { offer, source };
                    await view.request(offer);
                });
            },
            cancel: () => {
                requested.current = undefined;
                view?.cancel();
            }
        });
    }, [publish, device.key, device.secret, device.kind, matches, view, busy, error]);
    useLayoutEffect(() => () => publish(device.key), [publish, device.key]);
    return null;
}

// Use the same exclusions for an individual vault and the post-join review.
function mayOffer(file: FileModel, device: Device, sharing: VaultAccess, listings: Listings) {
    if (!sharing.targets || sharing.targets.has(device.key)) return false;
    return !listings.some(({ device: peer, view }) => peer.key === device.key &&
        view?.available.some(offer => view.matches.get(offer.id) === file));
}

function ambiguousCopy(model: AppModel, file: FileModel) {
    const root = vaultRoot(file);
    return model.files.some(other => other !== file && eligible(model, other) && vaultRoot(other) === root);
}

function canShare(model: AppModel, file: FileModel, ambiguous = ambiguousCopy(model, file)) {
    return !ambiguous && clean(model, file) && validName(file.name.replace(/\.kdbx$/i, ''));
}

// Missing access can also be intentional. Never select a vault by default or
// infer an entitlement from network membership, device presence or a name.
export function sharingReviews(model: AppModel, files: FileModel[], list: Device[], listings: Listings,
    access: ReadonlyMap<FileModel, VaultAccess>) {
    const devices = list.filter(device => isRosterMember(device) && device.kind !== 'headless');
    const reviews = new Map<Device, FileModel[]>();
    for (const file of files) {
        const sharing = access.get(file);
        if (!sharing || !ownsVault(model, file) || !eligible(model, file) ||
            !devices.some(device => sharing.shared.has(device.key)) || !canShare(model, file)) continue;
        for (const device of devices) {
            if (sharing.shared.has(device.key) || !mayOffer(file, device, sharing, listings)) continue;
            const choices = reviews.get(device) ?? [];
            choices.push(file);
            reviews.set(device, choices);
        }
    }
    return reviews;
}

export function ReviewSharing({ model, device, files, access, offline }: {
    model: AppModel; device: Device; files: FileModel[]; access: ReadonlyMap<FileModel, VaultAccess>; offline: boolean;
}) {
    const [selected, setSelected] = useState(new Map<FileModel, { db: FileModel['db']; device: Device; history?: string }>());
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const name = deviceName(device);
    const chosen = files.filter(file => {
        const choice = selected.get(file);
        return choice && choice.db === file.db && sameLink(choice.device, device) &&
            choice.history === access.get(file)?.historyNetworkId;
    });
    async function share() {
        if (!chosen.length || busy || offline) return;
        setBusy(true);
        setFailed(false);
        // Each grant is a separate, owner-checked vault transaction. A failed
        // grant leaves the other selections and their receipts intact.
        const results = await Promise.allSettled(chosen.map(async file => {
            await runtime(model).allowCopies(file, [device], true);
        }));
        setSelected(new Map());
        setFailed(results.some(result => result.status === 'rejected'));
        setBusy(false);
    }
    return <details class="kx-card vault-review">
        <summary>{t('Review sharing with {}', name)}</summary>
        <small class="muted">{t('{} does not have access to these vaults. Select only the vaults it can read and edit.', name)}</small>
        {files.map(file => <label key={file.id} class="cardlist__row">
            <span>{vaultDisplayName(model, file)}
                {access.get(file)?.historyNetworkId && <small class="muted">{t('Includes version history')}</small>}
            </span>
            <input type="checkbox" checked={chosen.includes(file)} disabled={busy || offline}
                onChange={event => {
                    const next = new Map(selected);
                    if (event.currentTarget.checked) next.set(file, { db: file.db, device, history: access.get(file)?.historyNetworkId });
                    else next.delete(file);
                    setSelected(next);
                }} />
        </label>)}
        <button type="button" class="pill" disabled={offline || busy || !chosen.length} onClick={() => void share()}>
            {busy ? t('Saving…') : t('Share selected with {}', name)}
        </button>
        {failed && <small role="alert">{t('Some vaults could not be shared. Review the remaining vaults and try again.')}</small>}
    </details>;
}

export function VaultSharing({ model, file, list, listings, offline, sharing, compact }: {
    model: AppModel; file: FileModel; list: Device[]; listings: Listings; offline: boolean;
    compact?: boolean;
    sharing: VaultAccess;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    const historyHint = useId();
    const sharingHint = useId();
    if (!ownsVault(model, file)) return null;
    if (compact) {
        if (error) return <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>;
        return busy ? <small role="status">{t('Saving…')}</small> : null;
    }
    // Only the owner's local copy can be offered. Existing permissions can
    // always be withdrawn, even if a new offer would now be ambiguous.
    const available = list.filter(device => sharing.shared.has(device.key) || mayOffer(file, device, sharing, listings));
    if (!available.length) return null;
    const name = vaultDisplayName(model, file);
    const ambiguous = ambiguousCopy(model, file);
    const blocked = offline || !canShare(model, file, ambiguous);
    async function save(granting: boolean, apply: () => Promise<void>) {
        if (busy || (granting && blocked)) return;
        setBusy(true);
        setError(false);
        try { await apply(); }
        catch { setError(true); }
        finally { setBusy(false); }
    }
    function change(devices: Device[], enabled: boolean, revoke?: Device[]) {
        return save(enabled && devices.length > 0, () => {
            const sync = runtime(model);
            return revoke ? sync.allowCopies(file, devices, enabled, revoke) : sync.allowCopies(file, devices, enabled);
        });
    }
    // A retained link belongs to this browser alone. Its grant must never
    // contribute to the Mesh checkbox or be withdrawn by the group action.
    const { members, backups, linked } = groupDevices(available);
    const names = (group: Device[]) => group.map(deviceName).join(', ');
    const twoWay = t('Two-way sync lets every member edit this vault. Share only with devices you trust.');
    const backupOnly = (nodes: Device[]) =>
        t('Encrypted backup from this device to {} only. Other members can’t download it.', names(nodes));
    const partialAccess = (selected: Device[]) => t('Current access · {}', names(selected));
    function choice(group: Device[], key: string, title: string, label: string, description: string, slot = key) {
        if (!group.length) return null;
        const selected = group.filter(device => sharing.shared.has(device.key));
        const pending = group.filter(device => !sharing.shared.has(device.key));
        const all = !pending.length;
        const partial = !all && !!selected.length;
        const hint = sharingHint + '-' + slot;
        const linkedChoice = key === 'linked' && !partial;
        const control = (
            <label class="cardlist__row">
                <span>{title}
                    {partial && <small class="muted">{t('Partially shared')}</small>}
                    {!linkedChoice && <small class="muted" id={hint}>{partial ? partialAccess(selected) : description}</small>}
                </span>
                <input type="checkbox" aria-label={label} aria-describedby={hint}
                    checked={all} ref={input => { if (input) input.indeterminate = partial; }}
                    disabled={busy || (!all && blocked)}
                    onChange={event => {
                        event.currentTarget.checked = all;
                        event.currentTarget.indeterminate = partial;
                        void change(all ? selected : pending, !all);
                    }} />
            </label>
        );
        return <Fragment key={key}>
            {linkedChoice ? <InlineHelp id={hint} label={t('About sharing {} with linked devices', name)}
                description={description}>{control}</InlineHelp> : control}
            {partial && <button type="button" class="link" disabled={busy}
                onClick={() => void change(selected, false)}>{t('Stop sharing')}</button>}
        </Fragment>;
    }
    function backupChoice(device: Device, index: number) {
        const target = deviceName(device);
        return choice([device], device.key, t('Back up to {}', target), t('Back up {} to {}', name, target),
            t('Encrypted backup only. Other members can’t download it.'), 'backup-' + index);
    }
    function memberChoice() {
        const nodes = members.filter(device => device.kind === 'headless');
        if (!nodes.length) return choice(members, 'members', t('Share with all members'), t('Share {} with all members', name), twoWay);
        if (nodes.length === members.length) return choice(nodes, 'members', t('Backup only'), t('Back up {} only', name), backupOnly(nodes));

        // Preserve old, per-device selections until the user explicitly
        // chooses a new scope. Shrinking the scope never requires a new save.
        const selected = members.filter(device => sharing.shared.has(device.key));
        const current = !selected.length ? 'none' : selected.length === members.length ? 'all' :
            selected.length === nodes.length && selected.every(device => device.kind === 'headless') ? 'backup' : 'partial';
        const targets = { none: [] as Device[], backup: nodes, all: members };
        const grants = (group: Device[]) => group.filter(device => !sharing.shared.has(device.key));
        const descriptions = {
            none: t('Share for two-way editing on trusted devices, or send a private backup to {}.', names(nodes)),
            backup: backupOnly(nodes),
            all: twoWay + ' ' + t('Members can get the latest Headless backup from {} even when this device is offline.', names(nodes)),
            partial: partialAccess(selected)
        };
        return <>
            <select class="mesh-sharing-mode" value={current} aria-label={t('Sharing for {}', name)}
                aria-describedby={sharingHint} disabled={busy} onChange={event => {
                    const value = event.currentTarget.value;
                    event.currentTarget.value = current;
                    if (value === current || (value !== 'none' && value !== 'backup' && value !== 'all')) return;
                    const next = targets[value];
                    void change(grants(next), true, selected.filter(device => !next.includes(device)));
                }}>
                {current === 'partial' && <option value="partial" disabled>{t('Partially shared')}</option>}
                <option value="none">{t('Private')}</option>
                <option value="backup" disabled={blocked && !!grants(nodes).length}>{t('Backup only')}</option>
                <option value="all" disabled={blocked && !!grants(members).length}>{t('Share with all members')}</option>
            </select>
            <small class="muted" id={sharingHint} aria-live="polite">{descriptions[current]}</small>
        </>;
    }
    function historyChoice() {
        // Check the full roster, including members excluded from new offers.
        // A partial selection can still withdraw a previous history grant.
        const roster = list.filter(isRosterMember);
        const networkId = roster.find(device => device.kind !== 'headless' && sharing.shared.has(device.key))?.networkId;
        if (!networkId || roster.some(device => device.networkId !== networkId)) return null;
        const checked = sharing.historyNetworkId === networkId;
        if (!checked && !roster.every(device => sharing.shared.has(device.key))) return null;
        const label = t('Also share version history');
        return <label class="cardlist__row">
            <span>{label}
                <small id={historyHint} class="muted">
                    {t('Older versions may include deleted items. Stopping sharing won’t remove copies already received.')}
                </small>
            </span>
            <input type="checkbox" aria-label={label} aria-describedby={historyHint}
                checked={checked} disabled={busy || (!checked && blocked)}
                onChange={event => {
                    event.currentTarget.checked = checked;
                    void save(!checked, () => runtime(model).shareHistory(file, !checked));
                }} />
        </label>;
    }
    return <div class="vault-sharing">
        {memberChoice()}
        {historyChoice()}
        {choice(linked, 'linked', t('Share with linked devices'), t('Share {} with linked devices', name),
            t('Two-way sync lets linked devices edit this vault. Share only with devices you trust.'))}
        {backups.map(backupChoice)}
        {ambiguous && <small>{t('Multiple local copies')}</small>}
        {error && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
    </div>;
}

interface OfferRow {
    listing: DeviceListing;
    offer: Offer;
    backup?: OfflineOffer;
    via?: Device;
}

function availableVaults(listings: Listings, backups: readonly OfflineOffer[]) {
    const byId = new Map<string, OfferRow>();
    const byKey = new Map(listings.map(listing => [listing.device.key, listing]));
    for (const listing of listings) {
        if (!listing.view?.ready || listing.device.kind === 'headless') continue;
        for (const offer of listing.view.available) byId.set(offer.id, { listing, offer });
    }
    for (const backup of backups) {
        const { grant, node, owner } = backup;
        if (byId.has(grant.id)) continue;
        const listing = byKey.get(grant.owner);
        const via = byKey.get(grant.node)?.device;
        if (!listing?.matches || listing.device.kind === 'headless' || !sameLink(listing.device, owner) ||
            via?.kind !== 'headless' || !sameLink(via, node)) continue;
        byId.set(grant.id, { listing, offer: grant, backup, via });
    }
    // A null match means ambiguous local copies. Keep its warning visible.
    return [...byId.values()].filter(({ listing, offer }) => !listing.matches?.get(offer.id));
}

function useAvailableVaults(model: AppModel, listings: Listings) {
    const sync = runtime(model);
    const config = sync.config;
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    const allowed = () => sync.config === config && config.enabled && canAccessDevices(model) &&
        access.state === 'open' && access.isCurrent(epoch) && !document.hidden && navigator.onLine !== false;
    const offers = allowed() ? availableVaults(listings, sync.offlineVaults.offers()) : [];
    const active = useRef<AbortController>(undefined);
    const [pending, setPending] = useState<string>();
    const [failed, setFailed] = useState(false);
    function cancel() {
        active.current?.abort();
        active.current = undefined;
        setPending(undefined);
    }
    useLayoutEffect(() => {
        const unsubscribe = access.subscribeInvalidation(cancel);
        return () => { unsubscribe(); cancel(); };
    }, [access, epoch, config]);
    useLayoutEffect(() => {
        // A direct offer superseding this route or a changed grant cancels
        // the old request. Neither starts another download automatically.
        if (pending && !offers.some(row => row.backup?.grant.signature === pending)) cancel();
    }, [pending, offers]);
    async function download(listing: DeviceListing, backup: OfflineOffer) {
        const { owner, node, grant } = backup;
        const current = () => allowed() && sync.offlineVaults.offers().some(item =>
            item.grant.signature === grant.signature && sameLink(item.owner, owner) && sameLink(item.node, node));
        if (active.current || !current() || listing.matches?.has(grant.id) ||
            model.fileInfos.some(info => info.shareSource?.id === grant.id)) return;
        const controller = new AbortController();
        active.current = controller;
        setPending(grant.signature);
        setFailed(false);
        const valid = () => active.current === controller && current();
        try {
            // Snapshot the owner's withdrawal history before download. The
            // Headless node stores bytes, never the enrollment relationship.
            const source = await prepareImport(listing.device, grant.id);
            if (!valid()) return;
            const bytes = await sync.offlineVaults.download(backup, controller.signal);
            await deliverCopy(model, listing.device, { source, name: grant.name, bytes }, valid, listing.receive);
        } catch {
            if (active.current === controller && allowed()) setFailed(true);
        } finally {
            if (active.current === controller) {
                active.current = undefined;
                setPending(undefined);
            }
        }
    }
    return { offers, pending, download, cancel, failed };
}

export function VaultOffers({ model, listings, browse, toggle, withdrawn, member, offline }: {
    member?: boolean; offline?: boolean;
    withdrawn: ReadonlySet<string>;
    model: AppModel; listings: Listings; browse: boolean; toggle(open: boolean): void;
}) {
    const transfer = useAvailableVaults(model, listings);
    const { offers } = transfer;
    const ready = listings.some(item => item.view?.ready && (item.device.kind !== 'headless' || item.device.roster));
    const pending = !!transfer.pending || listings.some(item => item.busy || item.view?.requested);
    const received = model.files.some(file => !!model.fileInfos.get(file.id)?.shareSource);
    const guide = member && !received && !offers.length && !listings.some(item => item.error);
    const checked = listings.some(item => item.device.kind !== 'headless' && isRosterMember(item.device) && item.view?.ready);
    const hint = offline ? t('Connect to the internet to check for shared vaults.') :
        !checked ? t('Checking for shared vaults… Keep both devices online and KeeWebX open.') :
        listings.some(item => isRosterMember(item.device) && item.device.kind !== 'headless' && !item.view?.ready) ?
            t('No vaults available from connected devices. Other devices may still be offline.') :
            t('No vaults shared yet. Ask the vault owner to share with this device.');
    return <>
        {listings.some(item => item.error) &&
            <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
        {(guide || offers.length > 0 || listings.some(item => item.device.kind !== 'headless')) &&
            <details class="kx-card vault-offers" open={browse} onToggle={event => {
                if (event.currentTarget.open !== browse) toggle(event.currentTarget.open);
            }}>
                <summary><span>{t('Available vaults')} {offers.length > 0 && <span>({offers.length})</span>}
                    {guide && <small role="status" class="muted">{hint}</small>}
                </span></summary>
                {!guide && !offers.length && <small class="muted">{!ready ? t('Keep both devices online and KeeWebX open.') :
                    received ? t('No other vaults available.') : t('No vaults shared yet.')}</small>}
                {offers.map(({ listing, offer, backup, via }) => {
                    const stored = model.fileInfos.find(info => info.shareSource?.id === offer.id);
                    const requested = backup ? transfer.pending === backup.grant.signature : listing.view?.requested === offer;
                    return <article key={offer.id} class="vault-offer">
                        <IconTile name="database" size={20} />
                        <span><strong>{offer.name}</strong>
                            <small class="muted">{t('Original owner · {}', deviceName(listing.device))}</small>
                            {via && <small class="muted">{t('Via {} · Last backup', deviceName(via))}</small>}
                        </span>
                        {listing.matches?.get(offer.id) === null ? <small>{t('Multiple local copies')}</small> :
                            stored && withdrawn.has(stored.id) ? <small>{t('A local copy already exists. Review it under Local copies before opening this offer.')}</small> :
                            stored ? <small>{t('Saved in this browser. Unlock it from your vaults.')}</small> :
                            requested ? <>
                                <small role="status">{t('Opening shared vault…')}</small>
                                <button type="button" class="link" onClick={backup ? transfer.cancel : listing.cancel}>{t('Cancel')}</button>
                            </> :
                            <button type="button" class="pill" disabled={pending}
                                onClick={() => backup ? void transfer.download(listing, backup) : listing.request(offer)}>
                                {t('Open shared vault')}
                            </button>}
                    </article>;
                })}
                {(transfer.failed || listings.some(item => item.view?.declined)) &&
                    <small role="status">{t('This vault is no longer available.')}</small>}
            </details>}
    </>;
}
