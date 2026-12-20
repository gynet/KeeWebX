import { vaultRoot } from 'app/vault-sync-host';
import type { ReceivedVault } from 'app/extension-host/sync-contribution';
import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { ownerTag, validName, type Offer } from '@keewebx/sync/catalog';
import { matchOpenVaults } from './discovery';
import type { CatalogSession } from './peer-catalogs';
import { getSessionAccess } from 'comp/app/session-access';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { clean, eligible, ownsVault } from './host';
import { runtime } from './runtime';
import { state, type Device } from './store';
import { deviceName, shareMode, type ShareMode } from './vault-status';

interface DeviceListing {
    device: Device;
    view?: CatalogSession & { matches: ReadonlyMap<string, FileModel | null> };
    shared?: Map<string, ShareMode>;
    busy: boolean;
    error: boolean;
    share(file: FileModel, checked: boolean): void;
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

export function DeviceCatalog({ model, device, firstImport, receive, publish }: {
    model: AppModel; device: Device; firstImport: boolean; publish: Publish;
    receive(copy: ReceivedVault): void;
}) {
    const sync = runtime(model);
    const [view, setView] = useState<CatalogSession>();
    const [selection, setSelection] = useState<{
        pairing: string; fileKey: string; shared: Map<string, ShareMode>; matches: ReadonlyMap<string, FileModel | null>;
    }>();
    const local = selection?.pairing === device.secret ? selection : undefined;
    const [error, setError] = useState(false);
    const [busy, setBusy] = useState(false);
    const [revision, refresh] = useState(0);
    const opened = model.files.filter(file => eligible(model, file));
    const fileKey = JSON.stringify(opened.map(f => [f.id, f.name, vaultRoot(f), ownsVault(model, f), clean(model, f)]));
    const matches = local?.fileKey === fileKey ? local.matches : undefined;
    const config = sync.config;
    const version = sync.catalogVersion();
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    // The host may replace its callback during a render while a copy is in flight.
    const receiver = useRef(receive);
    useLayoutEffect(() => { receiver.current = receive; }, [receive]);
    useLayoutEffect(() => {
        let active = true;
        const current = () => active && sync.config === config && config.enabled &&
            !document.hidden && navigator.onLine !== false && access.state === 'open' && access.isCurrent(epoch);
        const unsubscribe = sync.peerSessions.observe(device, {
            firstImport: firstImport ? current : undefined,
            changed: setView,
            received({ id, name }, bytes) {
                void Promise.all([ownerTag(device, id), matchOpenVaults(model, device)]).then(([owner, opened]) => {
                    if (!current()) return;
                    if (opened.matches.has(id) || model.fileInfos.some(info => info.shareSource?.id === id)) return;
                    receiver.current({ source: { id, owner }, name, bytes });
                }).catch(() => { if (current()) setError(true); });
            }
        });
        return () => {
            active = false;
            unsubscribe();
        };
    }, [sync, device.key, device.secret, config, access, epoch, firstImport]);

    useLayoutEffect(() => {
        let active = true;
        async function loadSharing() {
            const selected = new Map<string, ShareMode>();
            const { matches, byFile } = await matchOpenVaults(model, device);
            for (const [file, id] of byFile) {
                if (!ownsVault(model, file)) continue;
                const mode = shareMode(await state(file.id), device.key, id);
                if (mode) selected.set(file.id, mode);
            }
            if (active) setSelection({ pairing: device.secret, fileKey, shared: selected, matches });
        }
        void loadSharing().catch(() => { if (active) setError(true); });
        return () => { active = false; };
    }, [device.key, device.secret, version, revision, fileKey]);

    async function run(action: () => Promise<void>) {
        if (busy) return;
        setBusy(true); setError(false);
        try { await action(); }
        catch { setError(true); refresh(n => n + 1); }
        finally { setBusy(false); }
    }
    async function share(file: FileModel, checked: boolean) {
        await sync.allowCopy(file, device, checked);
        refresh(n => n + 1);
    }
    useLayoutEffect(() => {
        publish(device.key, {
            device, view: view && matches ? { ...view, matches } : undefined,
            shared: local?.shared, busy, error,
            share: (file, checked) => { void run(() => share(file, checked)); },
            request: offer => { if (view) void run(() => view.request(offer)); },
            cancel: () => view?.cancel()
        });
    }, [publish, device.key, device.secret, device.kind, local, matches, view, busy, error]);
    useLayoutEffect(() => () => publish(device.key), [publish, device.key]);
    return null;
}

export function VaultSharing({ model, file, listings, offline, canShare }: {
    model: AppModel; file: FileModel; listings: Listings; offline: boolean;
    canShare(file: FileModel, key: string): boolean;
}) {
    if (!ownsVault(model, file)) return null;
    // Preserve the ability to revoke a grant even if a duplicate, a pending
    // edit or a changed storage selection now prevents creating a new one.
    const choices = listings.filter(({ shared, device, view }) => shared?.has(file.id) ||
        (canShare(file, device.key) && !view?.available.some(offer => view.matches.get(offer.id) === file)));
    if (!choices.length) return null;
    const root = vaultRoot(file);
    const ambiguous = model.files.some(other => other !== file && eligible(model, other) && vaultRoot(other) === root);
    const blocked = offline || ambiguous || !clean(model, file) || !validName(file.name.replace(/\.kdbx$/i, ''));
    return <details class="vault-sharing">
        <summary><Icon name="folder" />{t('Manage sharing')}</summary>
        {ambiguous && <small>{t('Multiple local copies')}</small>}
        {choices.map(({ device, shared, busy, share }) => {
            const name = deviceName(device);
            const mode = shared?.get(file.id);
            return <label class="cardlist__row" key={device.key}>
                <span>{name}<small class="muted">{mode === 'copy' ? t('Copy only. Manage sync below.') :
                    device.kind === 'headless' ? t('Encrypted backup') : t('Two-way sync')}</small></span>
                <input type="checkbox" aria-label={t('Share {} with {}', vaultDisplayName(model, file), name)}
                    checked={!!mode} disabled={busy || !shared || (!mode && blocked)}
                    onChange={event => {
                        const checked = event.currentTarget.checked;
                        event.currentTarget.checked = !!mode;
                        share(file, checked);
                    }} />
            </label>;
        })}
    </details>;
}

export function VaultOffers({ model, listings, browse, toggle }: {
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
            <details class="vault-offers" open={browse} onToggle={event => {
                if (event.currentTarget.open !== browse) toggle(event.currentTarget.open);
            }}>
                <summary>{t('Available vaults')} {offers.length > 0 && <span>({offers.length})</span>}</summary>
                {!offers.length && <small class="muted">{ready ? t('No vaults shared yet.') :
                    t('Keep both devices online and KeeWebX open.')}</small>}
                {offers.map(({ listing, view, offer }) => {
                    const stored = model.fileInfos.some(info => info.shareSource?.id === offer.id);
                    return <article key={offer.id} class="vault-offer">
                        <span><strong>{offer.name}</strong>
                            <small class="muted">{t('Original owner · {}', deviceName(listing.device))}</small>
                        </span>
                        {view.matches.get(offer.id) === null ? <small>{t('Multiple local copies')}</small> :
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
