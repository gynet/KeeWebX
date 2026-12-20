import { vaultRoot } from 'app/vault-sync-host';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { Fragment } from 'preact';
import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { validName, type Offer, type ShareSource } from '@keewebx/sync/catalog';
import { groupDevices } from './device-groups';
import { matchOpenVaults } from './discovery';
import { prepareImport } from './enrollment';
import type { CatalogSession } from './peer-catalogs';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from 'app/i18n';
import { IconTile } from 'ui-kit/components';
import { vaultDisplayName } from 'app/vault-location';
import { clean, eligible, ownsVault } from './host';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName, type useVaultReport } from './vault-status';

interface DeviceListing {
    device: Device;
    view?: CatalogSession & { matches: ReadonlyMap<string, FileModel | null> };
    busy: boolean;
    error: boolean;
    request(offer: Offer): void;
    cancel(): void;
}

type Publish = (key: string, listing?: DeviceListing) => void;
export type Listings = readonly DeviceListing[];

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
        const current = () => active && sync.config === config && config.enabled &&
            !document.hidden && navigator.onLine !== false && access.state === 'open' && access.isCurrent(epoch);
        const unsubscribe = sync.peerSessions.observe(device, {
            changed: setView,
            received(offer, bytes) {
                if (requested.current?.offer !== offer) return;
                const { source } = requested.current;
                const { id, name } = offer;
                requested.current = undefined;
                void matchOpenVaults(model, device).then(opened => {
                    if (!current()) return;
                    if (opened.matches.has(id) || model.fileInfos.some(info => info.shareSource?.id === id)) return;
                    receiver.current({ source, name, bytes });
                }).catch(() => { if (current()) setError(true); });
            }
        });
        return () => {
            active = false;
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
            device, view: view && matches ? { ...view, matches } : undefined,
            busy, error,
            request: offer => {
                if (view) void run(async () => {
                    const source = await prepareImport(device, offer.id);
                    requested.current = { offer, source };
                    await view.request(offer);
                });
            },
            cancel: () => view?.cancel()
        });
    }, [publish, device.key, device.secret, device.kind, matches, view, busy, error]);
    useLayoutEffect(() => () => publish(device.key), [publish, device.key]);
    return null;
}

export function VaultSharing({ model, file, list, listings, offline, sharing, expanded }: {
    model: AppModel; file: FileModel; list: Device[]; listings: Listings; offline: boolean;
    expanded: boolean;
    sharing: NonNullable<ReturnType<typeof useVaultReport>['sharing']>;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);
    if (!ownsVault(model, file)) return null;
    // Only the owner's local copy can be offered. Existing permissions can
    // always be withdrawn, even if a new offer would now be ambiguous.
    const available = list.filter(device => {
        if (sharing.shared.has(device.key)) return true;
        if (!sharing.targets || sharing.targets.has(device.key)) return false;
        return !listings.some(({ device: peer, view }) =>
            peer.key === device.key && view?.available.some(offer => view.matches.get(offer.id) === file));
    });
    if (!available.length) return null;
    const name = vaultDisplayName(model, file);
    const root = vaultRoot(file);
    const ambiguous = model.files.some(other => other !== file && eligible(model, other) && vaultRoot(other) === root);
    const blocked = offline || ambiguous || !clean(model, file) || !validName(file.name.replace(/\.kdbx$/i, ''));
    async function change(devices: Device[], enabled: boolean) {
        if (busy || (enabled && blocked)) return;
        setBusy(true);
        setError(false);
        try { await runtime(model).allowCopies(file, devices, enabled); }
        catch { setError(true); }
        finally { setBusy(false); }
    }
    // A retained link belongs to this browser alone. Its grant must never
    // contribute to the Mesh checkbox or be withdrawn by the group action.
    const { members, backups, linked } = groupDevices(available);
    function choice(group: Device[], key: string, title: string, label: string) {
        if (!group.length) return null;
        const selected = group.filter(device => sharing.shared.has(device.key));
        const pending = group.filter(device => !sharing.shared.has(device.key));
        const all = !pending.length;
        const partial = !all && !!selected.length;
        const modes = [
            group.some(d => d.kind !== 'headless') && t('Two-way sync'),
            group.some(d => d.kind === 'headless') && t('Encrypted backup')
        ].filter(Boolean).join(' · ');
        return <Fragment key={key}>
            <label class="cardlist__row">
                <span>{title}
                    {partial && <small class="muted">{t('Partially shared')}</small>}
                    {expanded && <small class="muted">{modes}</small>}
                </span>
                <input type="checkbox" aria-label={label}
                    checked={all} ref={input => { if (input) input.indeterminate = partial; }}
                    disabled={busy || (!all && blocked)}
                    onChange={event => {
                        event.currentTarget.checked = all;
                        event.currentTarget.indeterminate = partial;
                        void change(all ? selected : pending, !all);
                    }} />
            </label>
            {partial && <button type="button" class="link" disabled={busy}
                onClick={() => void change(selected, false)}>{t('Stop sharing')}</button>}
        </Fragment>;
    }
    function backupChoice(device: Device) {
        const target = deviceName(device);
        return choice([device], device.key, t('Back up to {}', target), t('Back up {} to {}', name, target));
    }
    return <div class="vault-sharing">
        {choice(members, 'members', t('Share with all members'), t('Share {} with all members', name))}
        {expanded && members.length > 1 && members.filter(device =>
            device.kind === 'headless' && !sharing.targets?.has(device.key)).map(backupChoice)}
        {choice(linked, 'linked', t('Share with linked devices'), t('Share {} with linked devices', name))}
        {backups.map(backupChoice)}
        {ambiguous && <small>{t('Multiple local copies')}</small>}
        {error && <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
    </div>;
}

export function VaultOffers({ model, listings, browse, toggle, withdrawn }: {
    withdrawn: ReadonlySet<string>;
    model: AppModel; listings: Listings; browse: boolean; toggle(open: boolean): void;
}) {
    const offers = listings.flatMap(listing => {
        const { view } = listing;
        if (!view?.ready) return [];
        // An open local vault already has a row and a source label. Distinct
        // databases with the same display name must remain separate.
        return view.available.filter(offer => !view.matches.get(offer.id)).map(offer => ({ listing, view, offer }));
    });
    const ready = listings.some(item => item.device.kind !== 'headless' && item.view?.ready);
    const pending = listings.some(item => item.view?.requested);
    return <>
        {listings.some(item => item.error) &&
            <small role="alert">{t('Could not update sync data. Check browser storage and try again.')}</small>}
        {(offers.length > 0 || listings.some(item => item.device.kind !== 'headless')) &&
            <details class="kx-card vault-offers" open={browse} onToggle={event => {
                if (event.currentTarget.open !== browse) toggle(event.currentTarget.open);
            }}>
                <summary>{t('Available vaults')} {offers.length > 0 && <span>({offers.length})</span>}</summary>
                {!offers.length && <small class="muted">{ready ? t('No vaults shared yet.') :
                    t('Keep both devices online and KeeWebX open.')}</small>}
                {offers.map(({ listing, view, offer }) => {
                    const stored = model.fileInfos.find(info => info.shareSource?.id === offer.id);
                    return <article key={offer.id} class="vault-offer">
                        <IconTile name="database" size={20} />
                        <span><strong>{offer.name}</strong>
                            <small class="muted">{t('Original owner · {}', deviceName(listing.device))}</small>
                        </span>
                        {view.matches.get(offer.id) === null ? <small>{t('Multiple local copies')}</small> :
                            stored && withdrawn.has(stored.id) ? <small>{t('Delete the old copy under Pending cleanup before opening this vault again.')}</small> :
                            stored ? <small>{t('Saved in this browser. Unlock it from your vaults.')}</small> :
                            view.requested === offer ? <>
                                <small role="status">{t('Opening shared vault…')}</small>
                                <button type="button" class="link" onClick={listing.cancel}>{t('Cancel')}</button>
                            </> :
                            <button type="button" class="pill" disabled={listing.busy || pending}
                                onClick={() => listing.request(offer)}>{t('Open shared vault')}</button>}
                    </article>;
                })}
                {listings.some(item => item.view?.declined) && <small role="status">{t('This vault is no longer available.')}</small>}
            </details>}
    </>;
}
