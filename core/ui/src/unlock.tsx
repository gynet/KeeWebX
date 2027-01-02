/** No vault open: recent vaults on the left, an unlock card or a way to add one on the right. */
import { Fragment, type MouseEventHandler } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ByteUtils, Consts } from 'kdbxweb';
import type { FileModel } from 'models/file-model';
import type { StartPasskeySetup } from './unlock-passkey-setup';
import type { AppModel } from 'models/app-model';
import { canOpenProvider } from 'comp/app/vault-policy';
import { VaultApi } from 'comp/app/vault-api';
import { vaultStorage } from './extension-host/storage-runtime';
import type { RemoteConnection, RemoteUnlockOptions } from './extension-host/storage-contribution';
import { Locale } from 'util/locale';
import { Card, IconTile } from 'ui-kit/components';
import { Icon, Mark } from 'ui-kit/mark';
import { inputTypes } from './input-type';
import { t } from './i18n';
import { ImportVault } from './import-vault';
import { CreateVault } from './create-vault';
import { SwipeVaultRow } from './swipe-vault-row';
import { LocalPasskeyUnlock } from './local-passkey-unlock';
import { canUseLocalPasskeys, hasLocalPasskey, unlockWithLocalPasskey } from './local-passkeys';
import { SidebarToggle, useSidebarCollapse } from './sidebar-collapse';
import { PanelResizer } from 'ui-kit/panel-resizer';
import { ProviderOpen, browsableProviders, type ProviderItem } from './provider-open';
import { useStorageExtensions } from './storage-extensions';
import { getSessionAccess } from 'comp/app/session-access';
import { classifyStartFiles } from './start-files';
import { databaseFileAccept } from './database-file-accept';
import { readStartLink } from './start-link';
import { StartTools } from './start-tools';
import { canRefreshAppShell } from 'comp/browser/app-update-policy';
import { idleWorkspace, UpdateNotice } from './update-notice';
import { pendingRecentRemovals, RecentRemovalChanged, removeRecent, type PendingRemoval } from './recent-removal';
import { vaultSync, useWithdrawnCopies } from './extension-host/vault-sync';
import type { ReceivedVault } from './extension-host/sync-contribution';
import { localVaultLocation, vaultLocationIcon } from './vault-location';
import './start-flows.css';
import './unlock.css';

interface RecentFile {
    id: string;
    name: string;
    storage: string | null;
    path?: string | null;
}

type Pane =
    | { kind: 'create' }
    | { kind: 'import'; file?: File }
    | { kind: 'recent'; file: RecentFile }
    | { kind: 'file'; name: string; data: string; match?: RecentFile; received?: ReceivedVault['source']; key?: { name: string; data: string } }
    | { kind: 'remote'; url?: string; auth?: RemoteConnection['auth'] }
    | { kind: 'remote-unlock'; connection: RemoteConnection }
    | { kind: 'provider'; provider: string }
    | { kind: 'provider-unlock'; provider: string; item: ProviderItem }
    | { kind: 'none' };

const kdbxName = (name: string) => (/\.kdbx$/i.test(name) ? name : `${name}.kdbx`);

function confirmRemoval(file: RecentFile): boolean {
    const name = kdbxName(file.name);
    const message = file.storage === vaultStorage.local.id
        ? t('Forget the link to {} and its browser copy? The original file will stay on disk.', name)
        : file.storage
            ? t('Forget {} on this browser? Its cached copy and saved connection details will be removed. The remote database will not be deleted.', name)
            : t('Remove {} from this browser? This deletes the local copy and stops sync for this vault. Other devices keep their copies. Back up your vault first if this is your only copy.', name);
    const details = t('This also deletes the local version history, recovery copies and queued uploads for this vault.');
    return window.confirm(`${message}\n\n${details}`);
}

function StartAction({ id, icon, label, disabled, onClick }: {
    id?: string; icon: string; label: string; disabled: boolean; onClick: MouseEventHandler<HTMLButtonElement>;
}) {
    return <button type="button" class="add-row" id={id} disabled={disabled} onClick={onClick}>
        <IconTile class="add-row__icon" name={icon} size={20} />
        <span>{label}</span>
        <Icon name="chevron" size={16} />
    </button>;
}

function RemovalNotice({ file, remaining, busy, retry }: {
    file: RecentFile; remaining: PendingRemoval['remaining']; busy: boolean; retry: () => void;
}) {
    const description = useId();
    const link = remaining === 'link';
    return <div class="start__removal" role="alert">
        <p id={description} class="error">{link
            ? t('The browser copy of {} was removed, but the link remains. The file on disk is unchanged.', kdbxName(file.name))
            : t('The browser copy of {} was removed, but the recent vault list could not be saved.', kdbxName(file.name))}</p>
        <button type="button" class="link" aria-describedby={description} disabled={busy} onClick={retry}>
            {link ? t('Retry removing link') : t('Retry updating vault list')}
        </button>
    </div>;
}

function where(file: RecentFile): string {
    if (file.storage === vaultStorage.remote.id) return vaultStorage.remote.location(file.path);
    return localVaultLocation(file.storage) ?? t(file.storage!);
}

function toBase64(buf: ArrayBuffer): string {
    return ByteUtils.bytesToBase64(buf);
}

export function Unlock({ model, showForm = true, extensionRequest = false, onCancelExtensionRequest, onPasskeySetup, canOpen, onOpened, onCreating, onSettings, onExtensions, onMesh, received, consumed }: {
    onMesh?(trigger: HTMLButtonElement): void;
    received?: ReceivedVault; consumed?(): void;
    model: AppModel; showForm?: boolean; extensionRequest?: boolean; onCancelExtensionRequest?(): void; onPasskeySetup: StartPasskeySetup;
    canOpen?(): boolean; onOpened?(): void; onCreating?(busy: boolean): void; onSettings?(): void;
    onExtensions?(trigger: HTMLButtonElement): void;
}) {
    const sidebar = useSidebarCollapse('start');
    const storageExtensions = useStorageExtensions();
    const providers = browsableProviders();
    const providerTitle = (name: string) => storageExtensions.find(extension => extension.provider === name)?.title || t((Locale as Record<string, string>)[name] || name);
    const additional = !!onOpened;
    const [creating, setCreating] = useState(false);
    const [unlocking, setUnlocking] = useState(false);
    const [removing, setRemoving] = useState(false);
    const removal = useRef(false);
    const [dropping, setDropping] = useState(false);
    const [startup] = useState(() => additional ? undefined : readStartLink());
    const busy = creating || unlocking || removing;
    const admitted = () => getSessionAccess(model).state === 'open' && canOpen?.() !== false;
    const localAllowed = () => admitted() && model.settings.canOpen;
    const remoteAllowed = () => admitted() && canOpenProvider(vaultStorage.remote.id);
    const localFileAction = t('Open a file');
    const withdrawn = useWithdrawnCopies(model);
    const candidates: RecentFile[] = model.fileInfos.filter(fi => (!additional || !model.files.get(fi.id)?.active) && (!fi.storage || canOpenProvider(fi.storage))).map((fi) => ({
        id: fi.id,
        name: fi.name,
        storage: fi.storage,
        path: fi.path
    }));
    // Stopped copies remain available for local use. Never offer one to an extension.
    const recent = candidates.filter(file => {
        if (!model.fileInfos.get(file.id)?.shareSource) return true;
        return !withdrawn.loading && !(extensionRequest && (withdrawn.error || withdrawn.ids.has(file.id)));
    });
    const [selection, setPane] = useState<Pane>(() => startup?.kind === 'webdav' && remoteAllowed()
        ? { kind: 'remote', url: startup.url } : !additional && candidates[0] ? { kind: 'recent', file: candidates[0] } : { kind: 'none' });
    // Keep the initial selection while checking a received copy, without
    // mounting its credential form until it is known to be available.
    const pane: Pane = selection.kind === 'recent' && !recent.some(file => file.id === selection.file.id)
        ? { kind: 'none' } : selection;
    const main = useRef<HTMLElement>(null);
    useLayoutEffect(() => {
        if (!showForm) return;
        // Mobile file actions sit below the selected panel. Reveal the whole
        // panel after its autofocus and after an additional-vault dialog opens.
        const frame = requestAnimationFrame(() => {
            const panel = main.current;
            if (!panel?.getClientRects().length) return;
            panel.scrollTop = 0;
            panel.scrollIntoView({ block: 'start', behavior: 'instant' });
        });
        return () => cancelAnimationFrame(frame);
    }, [pane, showForm]);
    const fileInput = useRef<HTMLInputElement>(null);
    const readVersion = useRef(0);
    const setupIntent = useRef(0);
    const demoStarting = useRef(false);
    const [readingFile, setReadingFile] = useState(false);
    const [fileError, setFileError] = useState<{
        message: string;
        retry?: { file: File; key?: File };
        removalId?: string;
    } | null>(() =>
        startup?.kind === 'error' ? { message: t(startup.message) } : startup?.kind === 'webdav' && !remoteAllowed()
            ? { message: t('Opening remote databases is disabled.') } : null);
    useEffect(() => () => { ++readVersion.current; }, []);

    const cancelFileRead = () => {
        ++setupIntent.current;
        ++readVersion.current;
        setReadingFile(false);
        setFileError(null);
    };
    const selectPane = (next: Pane) => {
        if (busy || !admitted()) return;
        if ((next.kind === 'provider' || next.kind === 'provider-unlock') && !canOpenProvider(next.provider)) return;
        if (next.kind === 'create' && !model.settings.canCreate) return;
        if ((next.kind === 'remote' || next.kind === 'remote-unlock') && !remoteAllowed()) return;
        if (next.kind === 'import' && !model.settings.canImportCsv && !model.settings.canImportXml) return;
        if (next.kind === 'recent' && next.file.storage && !canOpenProvider(next.file.storage)) return;
        cancelFileRead();
        setPane(next);
    };
    // A new file selection cancels reads, but each partly removed vault
    // still needs its own retry until the last cleanup step commits.
    const [cleanups, setCleanups] = useState<ReadonlyMap<string, PendingRemoval>>();
    useEffect(() => {
        if (additional) return;
        let active = true;
        // Block the full removal action until the initial lookup settles.
        // An unreadable cache gives no evidence of a previous deletion.
        void pendingRecentRemovals(model).catch(() => new Map<string, PendingRemoval>()).then(restored => {
            if (active) setCleanups(restored);
        });
        return () => { active = false; };
    }, [model, additional]);
    const updateCleanup = (id: string, pending?: PendingRemoval) => {
        setCleanups(previous => {
            const next = new Map(previous);
            if (pending) next.set(id, pending);
            else next.delete(id);
            return next;
        });
    };
    const removeVault = async (file: RecentFile, pending?: PendingRemoval) => {
        if (!cleanups || !model.settings.canRemoveLatest || busy || removal.current) return;
        removal.current = true;
        setRemoving(true);
        const selected = pane.kind === 'recent' ? pane.file : pane.kind === 'file' ? pane.match : undefined;
        const original = selected && model.fileInfos.get(selected.id);
        const access = getSessionAccess(model), epoch = access.epoch;
        try {
            const result = pending ? await pending.retry() : await removeRecent(model, file.id, () => confirmRemoval(file));
            if (result === 'cancelled') return;
            if (result === 'removed' && !file.storage) vaultSync?.refresh(model);
            if (access.state !== 'open' || !access.isCurrent(epoch)) return;
            setFileError(previous => previous?.removalId === file.id ? null : previous);
            if (result === 'removed') {
                updateCleanup(file.id);
                if (selected && (!original || model.fileInfos.get(selected.id) !== original)) selectPane({ kind: 'none' });
            } else {
                updateCleanup(file.id, result);
            }
        } catch (error) {
            if (access.state !== 'open' || !access.isCurrent(epoch)) return;
            if (error instanceof RecentRemovalChanged) updateCleanup(file.id);
            setFileError({ removalId: file.id, message: error instanceof RecentRemovalChanged
                ? t('The vault changed during removal. Check its local copy before retrying.')
                : t('The local copy could not be removed. Its recent entry is retained. Retry, or unlock and download a backup before removing it.') });
        } finally {
            removal.current = false;
            setRemoving(false);
        }
    };
    const canDeselect = showForm && !additional && pane.kind === 'recent';
    const deselect = () => {
        if (!canDeselect || busy || !admitted()) return;
        const row = main.current?.closest('.start')?.querySelector<HTMLButtonElement>('.vault-row--on');
        selectPane({ kind: 'none' });
        // The form (including the password) is unmounted. Keep keyboard
        // focus on the browse action, or the vault row on narrow screens.
        requestAnimationFrame(() => {
            const panel = main.current;
            if (!panel?.querySelector('.start__welcome')) return;
            const browse = panel.querySelector<HTMLButtonElement>('.start-flow-drop');
            if (browse?.getClientRects().length) browse.focus({ preventScroll: true });
            else row?.focus({ preventScroll: true });
        });
    };
    const leaveForExtensions = () => {
        cancelFileRead();
        // Keep only the encrypted selection while the credential form is unmounted.
        setPane(current => {
            if (current.kind === 'file') return { kind: 'file', name: current.name, data: current.data, received: current.received };
            return current.kind === 'recent' ? current : { kind: 'none' };
        });
    };
    const launch = (open?: (trigger: HTMLButtonElement) => void) => open && ((trigger: HTMLButtonElement) => {
        if (busy || !admitted() || !model.settings.canOpenSettings) return;
        leaveForExtensions();
        open(trigger);
    });
    useLayoutEffect(() => {
        if (!received) return;
        consumed?.();
        if (!localAllowed() || busy) return;
        cancelFileRead();
        // Keep the displayed name unique across all destinations for a received copy.
        let name = received.name;
        for (let index = 2; model.fileInfos.getByName(name) || model.files.getByName(name); index++) {
            name = received.name + ' (' + index + ')';
        }
        setPane({ kind: 'file', name: name + '.kdbx', data: toBase64(received.bytes), received: received.source });
    }, [received]);
    const readFile = async (file: File, key?: File) => {
        if (!localAllowed() || busy) return;
        const epoch = getSessionAccess(model).epoch;
        const version = ++readVersion.current;
        setReadingFile(true);
        setFileError(null);
        try {
            const [data, keyData] = await Promise.all([file.arrayBuffer(), key?.arrayBuffer()]);
            if (version !== readVersion.current || !localAllowed() || !getSessionAccess(model).isCurrent(epoch)) return;
            if (!data.byteLength || data.byteLength !== file.size) {
                setFileError({ message: t('The database file could not be read completely. Download it to this device, then choose it again.'), retry: { file, key } });
                return;
            }
            // Match Classic's signature check before replacing the selected vault.
            const signature = data.byteLength >= 8 ? new DataView(data) : null;
            const magic = signature?.getUint32(0, true);
            const format = signature?.getUint32(4, true);
            if (magic !== Consts.Signatures.FileMagic || format !== Consts.Signatures.Sig2Kdbx) {
                setFileError({ message: t(magic === Consts.Signatures.FileMagic && format === Consts.Signatures.Sig2Kdb
                    ? Locale.openKdbFileBody : Locale.openWrongFileBody) });
                return;
            }
            // A file input supplies bytes, not a handle. Offer a matching recent
            // vault, but never silently bind a copy to a different file on disk.
            const id = await vaultStorage.local.matchingLink(model, data);
            if (version !== readVersion.current || !localAllowed() || !getSessionAccess(model).isCurrent(epoch)) return;
            const match = recent.find(item => item.id === id && item.storage === vaultStorage.local.id);
            ++setupIntent.current;
            setPane({ kind: 'file', name: file.name, data: toBase64(data), match, key: key && keyData ? { name: key.name, data: toBase64(keyData) } : undefined });
        } catch {
            if (version === readVersion.current) {
                setFileError({ message: t(key ? 'Unable to read the database or key file. Retry or choose the files again.' : Locale.openFailedRead), retry: { file, key } });
            }
        } finally {
            if (version === readVersion.current) setReadingFile(false);
        }
    };
    const chooseFile = async () => {
        if (!model.settings.canOpen) return;
        const input = fileInput.current;
        const file = input?.files?.[0];
        try {
            if (file) await readFile(file);
        } finally {
            // Keep the native selection alive until the file read has finished.
            // A newer selection must not be cleared by an older pending read.
            if (input && input.files?.[0] === file) input.value = '';
        }
    };
    const openDemo = () => {
        if (busy || demoStarting.current || !admitted() || !model.settings.canOpenDemo) return;
        demoStarting.current = true; cancelFileRead(); setPane({ kind: 'none' }); setUnlocking(true);
        try { VaultApi.openDemo({}); }
        catch { demoStarting.current = false; setUnlocking(false); setFileError({ message: t('Unable to open the demo.') }); }
    };
    useEffect(() => {
        if (startup?.kind !== 'demo') return;
        if (model.settings.canOpenDemo) openDemo();
        else setFileError({ message: t('Opening the demo is disabled.') });
    }, []);
    const dropFiles = (files: File[]) => {
        if (busy || !admitted() || document.querySelector('dialog[open]')) return;
        if (pane.kind === 'create' || pane.kind === 'import') {
            setFileError({ message: t('Finish or leave the current create/import form before dropping files.') }); return;
        }
        try {
            const source = classifyStartFiles(files, model.settings);
            if (source.kind === 'import') selectPane({ kind: 'import', file: source.file });
            else void readFile(source.file, source.key);
        } catch (error) { setFileError({ message: t((error as Error).message) }); }
    };

    // Loading a recent vault can briefly render the welcome pane while its
    // permissions are checked. Only offer updates on a genuinely idle start.
    const idleForUpdates = showForm && !additional && selection.kind === 'none' && !extensionRequest &&
        !received && !busy && !readingFile && !dropping && !fileError && idleWorkspace(model);
    return (
        <div class={`start start--foldable${sidebar.collapsed ? ' sidebar-folded' : ''}${dropping ? ' start--dropping' : ''}`} style={{ '--start-sidebar-width': `${sidebar.width}px` }}
            onKeyDown={event => {
                if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !canDeselect || busy ||
                    (event.target as Element).closest('dialog, [role="dialog"]')) return;
                event.preventDefault();
                deselect();
            }}
            onDragOver={event => {
                if (!event.dataTransfer?.types.includes('Files')) return;
                event.preventDefault(); event.stopPropagation();
                event.dataTransfer.dropEffect = localAllowed() && !busy ? 'copy' : 'none';
                setDropping(localAllowed() && !busy);
            }}
            onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropping(false); }}
            onDrop={event => {
                event.preventDefault(); event.stopPropagation(); setDropping(false);
                if (event.dataTransfer?.files.length) dropFiles([...event.dataTransfer.files]);
            }}>
            <aside class="start__side" aria-label={t('Your vaults')}>
                <div class="start__brand">
                    <span><Mark size={30} />KeeWebX</span>
                    <SidebarToggle collapsed={sidebar.collapsed} toggle={sidebar.toggle} controls="start-sidebar-content" label={t('Your vaults')} />
                </div>
                <div class="sidebar-rail">
                    {model.settings.canOpen && <button type="button" class="round" disabled={busy}
                        aria-label={localFileAction} title={localFileAction} onClick={() => {
                            if (!localAllowed()) return;
                            sidebar.toggle();
                            fileInput.current?.click();
                        }}><Icon name="folder-open" size={18} /></button>}
                </div>
                <div id="start-sidebar-content" class="start-sidebar-content">
                    {withdrawn.error && <small role="alert">{t('Could not check received vaults. Check browser storage and try again.')}</small>}
                    {withdrawn.ids.size > 0 && !additional && !extensionRequest && onMesh &&
                        <button type="button" class="link" disabled={busy} onClick={e => launch(onMesh)?.(e.currentTarget)}>
                            {t('Mesh')} · {t('Local copies')} ({withdrawn.ids.size})
                        </button>}
                    {recent.length > 0 && <div class="start__vaults-heading">
                        <h2 class="start__heading">{t('Your vaults')}</h2>
                        {canDeselect && <button type="button" class="link" disabled={busy}
                            aria-keyshortcuts="Escape" onClick={deselect}>{t('Deselect')}</button>}
                    </div>}
                    {recent.length > 0 && <Card class="start__recent">
                        {recent.map((file) => {
                            const on = pane.kind === 'recent' && pane.file.id === file.id;
                            const stopped = withdrawn.ids.has(file.id);
                            const review = stopped || (withdrawn.error && model.fileInfos.get(file.id)?.shareSource);
                            const pending = cleanups?.get(file.id);
                            const retryable = pending && pending.isCurrent();
                            return <Fragment key={file.id}>
                                <SwipeVaultRow>
                                    <button
                                        class={on ? 'vault-row vault-row--on' : 'vault-row'}
                                        disabled={busy}
                                        data-vault={file.name}
                                        aria-current={on ? 'true' : undefined}
                                        onClick={() => selectPane({ kind: 'recent', file })}
                                        onKeyDown={event => {
                                            if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
                                                || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
                                            const rows = [...event.currentTarget.closest('.start')!.querySelectorAll<HTMLButtonElement>('.vault-row[data-vault]:not(:disabled)')]
                                                .filter(row => row.getClientRects().length);
                                            const index = rows.indexOf(event.currentTarget);
                                            if (index < 0) return;
                                            event.preventDefault();
                                            const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
                                                : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
                                            rows[next]?.focus();
                                        }}
                                    >
                                        <IconTile class="vault-row__icon" name={vaultLocationIcon(file.storage)} size={20} />
                                        <span class="vault-row__text">
                                            <span class="vault-row__name">{kdbxName(file.name)}</span>
                                            <span class="vault-row__where">{stopped ? t('Local copy · Sharing stopped') : where(file)}</span>
                                        </span>
                                    </button>
                                    {!additional && !review && model.settings.canRemoveLatest && <button class="round vault-row__remove"
                                        aria-label={t('Remove {} from this browser', kdbxName(file.name))}
                                        title={t(file.storage ? 'Forget this vault' : 'Remove local copy')}
                                        disabled={busy || !cleanups || retryable}
                                        onClick={() => void removeVault(file)}><Icon name="trash" size={16} /></button>}
                                </SwipeVaultRow>
                                {retryable && <RemovalNotice file={file} remaining={pending.remaining} busy={busy}
                                    retry={() => void removeVault(file, pending)} />}
                            </Fragment>;
                        })}
                    </Card>}
                    <h2 class={recent.length ? 'start__heading start__gap' : 'start__heading'}>{t('Add a vault')}</h2>
                    <Card class="start__actions">
                        {model.settings.canOpen && <>
                            <input ref={fileInput} type="file" accept={databaseFileAccept(navigator)} disabled={busy}
                                hidden onChange={chooseFile} id="open-file-input" />
                            <StartAction id="open-file" icon="folder-open" label={localFileAction} disabled={busy}
                                onClick={() => { if (localAllowed()) fileInput.current?.click(); }} />
                        </>}
                        {readingFile && <p role="status">{t('Reading file…')}</p>}
                        {fileError && <div role="alert" id="open-file-error">
                            <p class="error">{fileError.message}</p>
                            <button type="button" class="link" onClick={() => {
                                if (fileError.retry) void readFile(fileError.retry.file, fileError.retry.key);
                                else fileInput.current?.click();
                            }}>{fileError.retry ? t('Retry reading file') : t('Choose another file')}</button>
                        </div>}
                        {model.settings.canCreate && <StartAction id="create-vault" icon="plus" label={t('Create a vault')}
                            disabled={busy} onClick={() => selectPane({ kind: 'create' })} />}
                        {canOpenProvider(vaultStorage.remote.id) && <StartAction id={vaultStorage.remote.action.id} icon={vaultStorage.remote.action.icon} label={vaultStorage.remote.action.label()}
                            disabled={busy} onClick={() => selectPane({ kind: 'remote' })} />}
                        {providers.map(provider => <StartAction key={provider.name} icon="cloud" label={providerTitle(provider.name)}
                            disabled={busy} onClick={() => selectPane({ kind: 'provider', provider: provider.name })} />)}
                        {!additional && onMesh && !extensionRequest &&
                            <StartAction icon="mesh" label={t('Set up Mesh')} disabled={busy}
                                onClick={event => launch(onMesh)?.(event.currentTarget)} />}
                        {(model.settings.canImportXml || model.settings.canImportCsv) &&
                            <StartAction id="import-vault" icon="file" label={t('Import XML or CSV')}
                                disabled={busy} onClick={() => selectPane({ kind: 'import' })} />}
                        {!additional && model.settings.canOpenDemo &&
                            <StartAction id="open-demo" icon="play" label={t('Try the demo')} disabled={busy} onClick={openDemo} />}
                    </Card>
                </div>
                {!additional && <StartTools model={model} disabled={busy} beforeOpen={cancelFileRead} onSettings={onSettings}
                    onMesh={extensionRequest ? undefined : launch(onMesh)} onExtensions={launch(onExtensions)} />}
            </aside>
            <PanelResizer label={t('Resize Your vaults panel')} value={sidebar.width} min={240} max={sidebar.max}
                onChange={sidebar.setWidth} onReset={() => sidebar.setWidth(360)} />
            {showForm && <main ref={main} class="start__main" style={extensionRequest ? { flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start' } : undefined}>
                {extensionRequest && <div class="card kx-card start__request" role="status">
                    <p>{t('Unlock to connect a browser extension')}</p>
                    <button class="pill" type="button" onClick={onCancelExtensionRequest}>{t('Cancel extension request')}</button>
                </div>}
                {(((pane.kind === 'provider' || pane.kind === 'provider-unlock') && !canOpenProvider(pane.provider)) || (pane.kind === 'file' && !model.settings.canOpen) || (pane.kind === 'create' && !model.settings.canCreate) ||
                    ((pane.kind === 'remote' || pane.kind === 'remote-unlock') && !canOpenProvider(vaultStorage.remote.id)) ||
                    (pane.kind === 'recent' && pane.file.storage && !canOpenProvider(pane.file.storage))) ? <p role="status">{t('This action is disabled by the host.')}</p>
                    : pane.kind === 'provider' ? <ProviderOpen key={pane.provider} model={model} provider={providers.find(provider => provider.name === pane.provider)!} title={providerTitle(pane.provider)} canOpen={canOpen}
                        cancel={() => selectPane({ kind: 'none' })} select={item => selectPane({ kind: 'provider-unlock', provider: pane.provider, item })} />
                    : pane.kind === 'import' ? <div class="card"><ImportVault key={pane.file?.name} initialFile={pane.file} model={model} onDone={onOpened} canImport={canOpen} /></div>
                    : pane.kind === 'create' ? <CreateVault model={model} onCreated={onOpened} onBusyChange={busy => { setCreating(busy); onCreating?.(busy); }} /> : pane.kind === 'remote' ? (
                    <vaultStorage.remote.Form initialUrl={pane.url} initialAuth={pane.auth} canCheck={remoteAllowed}
                        onNext={connection => selectPane({ kind: 'remote-unlock', connection })} />
                ) : pane.kind === 'none' ? (
                    <div class="card start__welcome">
                        <Mark size={64} />
                        <h1 class="card__title">{t('Open a vault')}</h1>
                        {model.settings.canOpen && <button type="button" class="start-flow-drop" disabled={busy}
                            onClick={() => { if (localAllowed()) fileInput.current?.click(); }}>
                            <IconTile name="file-lock" size={24} />
                            <strong>{t('Drop a KeePass file or click to browse')}</strong>
                            <span>{t('You can include its key file.')}</span>
                        </button>}
                        {idleForUpdates && canRefreshAppShell() && <UpdateNotice model={model} />}
                    </div>
                ) : (
                    <UnlockCard key={JSON.stringify(pane)} model={model} pane={pane} canOpen={canOpen} onBusyChange={setUnlocking} onOpened={onOpened} onUnlock={cancelFileRead}
                        onOpenLinked={file => selectPane({ kind: 'recent', file })}
                        onEditConnection={(url, auth) => selectPane({ kind: 'remote', url, auth })}
                        onCancel={() => { cancelFileRead(); setUnlocking(false); setPane({ kind: 'none' }); }}
                        capturePasskeySetup={() => {
                            const intent = setupIntent.current;
                            return (file, password, keyFile) => {
                                if (setupIntent.current === intent) onPasskeySetup(file, password, keyFile);
                            };
                        }} />
                )}
            </main>}
        </div>
    );
}

function UnlockCard({ model, pane, onUnlock, onCancel, capturePasskeySetup, canOpen, onOpened, onBusyChange, onOpenLinked, onEditConnection }: {
    model: AppModel;
    pane: Exclude<Pane, { kind: 'remote' } | { kind: 'none' } | { kind: 'create' } | { kind: 'import'; file?: File } | { kind: 'provider' }>;
    onBusyChange: (busy: boolean) => void;
    onCancel(): void;
    onOpenLinked(file: RecentFile): void;
    onEditConnection: RemoteUnlockOptions['edit'];
    onUnlock(): void; capturePasskeySetup(): StartPasskeySetup;
    canOpen?(): boolean; onOpened?(): void;
}) {
    const mounted = useRef(true);
    const canceled = useRef(false);
    const opening = useRef(false);
    const admission = () => mounted.current && canOpen?.() !== false &&
        (pane.kind === 'recent' || (pane.kind === 'file' ? model.settings.canOpen : canOpenProvider(pane.kind === 'provider-unlock' ? pane.provider : vaultStorage.remote.id)));
    const [setupAfterUnlock, setSetupAfterUnlock] = useState(false);
    const [password, setPassword] = useState('');
    const info = pane.kind === 'recent' ? model.fileInfos.get(pane.file.id) : undefined;
    const passkeyAvailable = hasLocalPasskey(info) && canUseLocalPasskeys();
    const [passwordMode, setPasswordMode] = useState(false);
    const passwordVisible = !passkeyAvailable || passwordMode;
    const [show, setShow] = useState(false);
    const [capsLock, setCapsLock] = useState(false);
    const updateCapsLock = (event: KeyboardEvent) => {
        if (!event.isComposing) setCapsLock(event.getModifierState?.('CapsLock') ?? false);
    };
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const passwordInput = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        if (passwordVisible && !busy) passwordInput.current?.focus();
    }, [passwordVisible, busy]);
    useLayoutEffect(() => {
        if (!busy && error === t('Wrong password') && document.activeElement === document.body) passwordInput.current?.focus();
    }, [busy, error]);
    const [diagnostic, setDiagnostic] = useState('');
    const remote = vaultStorage.remote.useUnlock({
        connection: pane.kind === 'remote-unlock' ? pane.connection : undefined,
        recent: pane.kind === 'recent' && pane.file.storage === vaultStorage.remote.id
            ? { path: pane.file.path, auth: info?.opts?.auth } : undefined,
        busy, error, edit: onEditConnection,
        canCheck: () => admission() && getSessionAccess(model).state === 'open'
    });
    const errorDetails = useRef<HTMLDetailsElement>(null);
    const setMessage = (message: string, failure?: unknown) => {
        errorDetails.current?.removeAttribute('open');
        setDiagnostic('');
        remote.setFailure(failure);
        setError(message);
    };
    const [keyFile, setKeyFile] = useState<{ name: string; data: string } | null>(pane.kind === 'file' ? pane.key ?? null : null);
    const [readingKey, setReadingKey] = useState(false);
    const keyInput = useRef<HTMLInputElement>(null);
    const link = vaultStorage.local.useUnlock(model, {
        candidate: (pane.kind === 'file' && !pane.received) || (pane.kind === 'recent' && !!info && !info.storage),
        id: info?.id, busy, readingKey, admission,
        mounted: () => mounted.current,
        canContinue: () => !canceled.current && canOpen?.() !== false
    });
    useLayoutEffect(() => () => {
        mounted.current = false;
        // The first successful open can unmount this card before its promise resumes.
        if (!opening.current) link.clear();
    }, []);
    useLayoutEffect(() => { onBusyChange(busy || link.choosing); return () => onBusyChange(false); }, [busy, link.choosing]);
    const name =
        pane.kind === 'recent'
            ? pane.file.name
            : pane.kind === 'file'
            ? pane.name
            : pane.kind === 'provider-unlock' ? pane.item.name : pane.connection.url.split('/').pop()?.split('?')[0] || 'vault';
    const linkedPath = pane.kind === 'recent' && pane.file.storage === vaultStorage.local.id ? pane.file.path
        : pane.kind === 'provider-unlock' && pane.provider === vaultStorage.local.id ? pane.item.path : undefined;
    const linkedRecovery = !!(linkedPath && info?.modified && !info.cacheInvalid);
    const sub =
        linkedPath ? t('Linked local file') : pane.kind === 'recent' ? where(pane.file) : pane.kind === 'file' ? t('Browser storage') : pane.kind === 'provider-unlock' ? t((Locale as Record<string, string>)[pane.provider] || pane.provider) : vaultStorage.remote.location();

    const finishUnlock = async (open: () => Promise<unknown>, afterOpen?: (file: FileModel) => void) => {
        const access = getSessionAccess(model), epoch = access.epoch;
        opening.current = true;
        try {
            if (linkedPath && !linkedRecovery) await vaultStorage.local.requireAccess(linkedPath);
            access.assertOpen(epoch);
            if (!admission()) throw new Error('Open canceled');
            const id = await open();
            const file = typeof id === 'string' ? model.files.get(id) : undefined;
            // The open pipeline checked admission before publishing this file. A normal
            // unmount after publication must still complete the selected destination.
            const current = () => !canceled.current && access.state === 'open' && access.isCurrent(epoch) &&
                canOpen?.() !== false && !!file?.active && model.files.get(file.id) === file;
            if (!file || !current()) return;
            if (pane.kind === 'file' && pane.received) {
                try {
                    if (!vaultSync) throw Error('Sync provider unavailable');
                    await vaultSync.acceptCopy(model, file, pane.received, ByteUtils.arrayToBuffer(ByteUtils.base64ToBytes(pane.data)));
                } catch {
                    // The vault is already open. Do not discard it or automatically
                    // re-enroll on later unlocks after the user stopped sharing.
                    if (current()) window.alert(t('The vault opened, but sync could not start. Check Mesh before editing.'));
                }
            } else if (link.selected) {
                await link.finish(file, current);
            }
            if (!current()) return;
            afterOpen?.(file);
            onOpened?.();
        } finally {
            opening.current = false;
            if (!mounted.current) link.clear();
        }
    };

    const unlock = async (e: Event) => {
        e.preventDefault();
        if (busy || opening.current || readingKey || link.choosing || !admission()) return;
        if (setupAfterUnlock && info?.keyFileHash && !keyFile) {
            setMessage(t('Provide the current key file when this vault requires one.'));
            return;
        }
        onUnlock();
        setBusy(true);
        setMessage('');
        try {
            const setup = setupAfterUnlock ? capturePasskeySetup() : undefined;
            await finishUnlock(async () => {
                const credentials = { password, canOpen: admission,
                    ...(keyFile && { keyFileData: keyFile.data, keyFileName: keyFile.name }) };
                let result: unknown;
                if (pane.kind === 'recent') {
                    result = await VaultApi.unlock({ id: pane.file.id, ...credentials });
                } else if (pane.kind === 'file') {
                    if (pane.received && model.fileInfos.getByName(pane.name.replace(/\.kdbx$/i, ''))) throw Error('Duplicate file');
                    result = await VaultApi.openData({ name: pane.name, data: pane.data, shareSource: pane.received, ...credentials });
                } else if (pane.kind === 'provider-unlock') {
                    result = await VaultApi.openProvider({ ...pane.item, storage: pane.provider, ...credentials });
                } else {
                    result = await vaultStorage.openRemote(pane.connection, credentials);
                }
                return (result as { openedFileId?: unknown })?.openedFileId;
            }, file => setup?.(file, password, keyFile ?? undefined));
        } catch (err) {
            if (!mounted.current) return;
            const msg = err instanceof Error ? err.message : String(err);
            const accessError = linkedPath && vaultStorage.local.accessError(msg);
            if (msg === 'invalid-password') setMessage(t('Wrong password'));
            else if (accessError) setMessage(accessError);
            else {
                setMessage(remote.describeError(msg) ?? `${t(Locale.openErrorDescription)}. ${t('Try again or choose another file.')}`, err);
                setDiagnostic(msg);
            }
            setBusy(false);
        }
    };

    const keyRequired = !!(info?.keyFileName || info?.keyFileHash);
    const keyVisible = keyRequired || !!keyFile;
    const keyControl = (
        <div class="unlock-key-file">
            <input ref={keyInput} id="unlock-key-file" type="file" hidden disabled={busy || readingKey}
                onChange={async (event) => {
                    const file = event.currentTarget.files?.[0];
                    if (!file) return;
                    setReadingKey(true);
                    try {
                        const data = await file.arrayBuffer();
                        if (admission()) { setKeyFile({ name: file.name, data: toBase64(data) }); setMessage(''); }
                    }
                    catch { setMessage(t('Unable to read the key file.')); }
                    finally { setReadingKey(false); }
                }} />
            <button type="button" class="link" disabled={busy || readingKey} onClick={() => keyInput.current?.click()}>
                {keyFile ? t('Key file: {}', keyFile.name) : t('Use a key file')}
            </button>
            {keyFile && <button type="button" class="link" disabled={busy || readingKey} onClick={() => {
                setKeyFile(null); if (keyInput.current) keyInput.current.value = '';
            }}>{t('Remove key file')}</button>}
        </div>
    );

    return (<>
        <form class="card kx-card unlock-card" onSubmit={event => passwordVisible ? unlock(event) : event.preventDefault()}>
            <Mark size={76} />
            <h1 class="card__title">{kdbxName(name)}</h1>
            <p class="card__sub">{sub}</p>
            {pane.kind === 'file' && !pane.received && !pane.match &&
                model.fileInfos.getMatch(null, pane.name.replace(/\.kdbx$/i, ''), null) &&
                <p class="unlock-card__help">{t('A vault with this name is already saved. This file will open as a separate copy.')}</p>}
            {pane.kind === 'file' && pane.match && !link.selected && <p class="unlock-card__help">
                {t('This copy matches a linked vault. Changes here stay in browser storage.')} {' '}
                <button type="button" class="link" disabled={busy || link.choosing}
                    onClick={() => onOpenLinked(pane.match!)}>{t('Open linked vault')}</button>
            </p>}
            {linkedPath && <p class="unlock-card__help">{t(linkedRecovery
                ? 'Unlock to recover changes waiting to be saved to the linked file.'
                : 'Changes are saved to the selected file.')}</p>}
            <div class="unlock-card__password" id="unlock-password-fields" hidden={!passwordVisible}>
                <label class="sr-only" for="password">{t('Master password')}</label>
                <input
                    id="password" ref={passwordInput}
                    class={error ? 'input input--error' : 'input'}
                    {...inputTypes[show ? 'text' : 'password']}
                    placeholder={t('Master password')}
                    value={password}
                    onInput={(e) => setPassword(e.currentTarget.value)}
                    onKeyDown={updateCapsLock}
                    onKeyUp={updateCapsLock}
                    onBlur={() => setCapsLock(false)}
                    aria-describedby={[capsLock && 'unlock-caps-lock', error && 'unlock-error'].filter(Boolean).join(' ') || undefined}
                    aria-invalid={!!error}
                    disabled={busy || !passwordVisible}
                />
                <button type="button" class="icon-btn" disabled={busy || !passwordVisible}
                    aria-label={show ? t('Hide password') : t('Show password')}
                    onClick={() => setShow(!show)}>
                    <Icon name="eye" size={18} />
                </button>
            </div>
            {passwordVisible && capsLock && <p id="unlock-caps-lock" role="status">{t('Caps Lock is on')}</p>}
            {keyRequired && <p class="unlock-card__help">{t('This vault uses a key file.')}</p>}
            {keyVisible && keyControl}
            {error && (
                <p class="error" role="alert" id="unlock-error">
                    {error}
                </p>
            )}
            {diagnostic && <details ref={errorDetails} id="unlock-error-details" style={{ alignSelf: 'stretch' }}>
                <summary>{t('Error details')}</summary>
                <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }}>{diagnostic}</pre>
            </details>}
            {remote.actions}
            {pane.kind === 'file' && pane.received && <p class="unlock-card__help">
                {t('Unlock to save this vault and sync changes with its owner.')}
            </p>}
            {link.controls}
            {passwordVisible && <button class="pill pill--primary pill--block unlock-card__action" id="unlock" disabled={busy || readingKey || link.choosing}>
                {busy ? t('Unlocking…') : setupAfterUnlock ? t('Unlock & set up passkey') : t('Unlock with password')}
            </button>}
            <LocalPasskeyUnlock model={model} id={pane.kind === 'recent' ? pane.file.id : undefined}
                setupAfterUnlock={setupAfterUnlock} onSetupChange={setSetupAfterUnlock}
                unlockPasskey={id => finishUnlock(async () => {
                    await unlockWithLocalPasskey(model, id, keyFile, admission);
                    return id;
                })}
                busy={busy || readingKey || link.choosing} setBusy={setBusy} setMessage={setMessage} onAttempt={onUnlock}
                passwordVisible={passwordVisible} onPasswordMode={setPasswordMode}
                optionsOpen={!!error} onForgot={() => { setPasswordMode(true); passwordInput.current?.focus(); }}
                options={!keyVisible && keyControl} />
            <button type="button" class="link unlock-card__cancel" onClick={() => {
                canceled.current = true;
                mounted.current = false;
                link.clear();
                onCancel();
            }}>{t('Cancel unlock')}</button>
        </form>
        {remote.dialog}
    </>);
}
