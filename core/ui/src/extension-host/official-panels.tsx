import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { RuntimeInfo } from 'const/runtime-info';
import type { OfficialEntry } from 'extension-contract/official';
import { compareExtensionVersions } from 'extension-contract/versions';
import { ActionRow, Card, IconTile, Switch } from 'ui-kit/components';
import { Icon } from 'ui-kit/mark';
import { t } from '../i18n';
import { PromptDialog } from '../prompt-dialog';
import type { InstalledPack, OfficialRegistryState } from './official-registry';
import { useOfficialPacks } from './official-runtime';

export type ExtensionView = 'installed' | 'browse';
type Runtime = ReturnType<typeof useOfficialPacks>;
interface Host {
    view: ExtensionView;
    selected?: string;
    open(id: string, trigger: HTMLButtonElement): void;
    back(): void;
}

function errorMessage(error: NonNullable<OfficialRegistryState['error']>) {
    switch (error) {
        case 'network': return t('Could not reach the official marketplace. Check your connection and try again.');
        case 'storage': return t('Could not access pack storage in this browser.');
        case 'expired': return t('The catalog has expired. Check for updates to refresh it.');
        case 'withdrawn': return t('This pack was withdrawn from the official marketplace.');
        case 'incompatible': return t('Requires an app update');
        case 'conflict': return t('Could not make this change. Check for updates and try again.');
        default: return t('KeeWebX could not verify the catalog or pack.');
    }
}

function item(entry?: OfficialEntry, installed?: InstalledPack) {
    const pack = installed?.pack;
    const newer = !!entry && !!pack && compareExtensionVersions(entry.version, pack.version) > 0;
    const incompatible = !!entry?.minHostVersion && compareExtensionVersions(RuntimeInfo.version, entry.minHostVersion) < 0;
    const info = !pack || newer ? entry! : pack;
    const icon = info.kind === 'language' ? 'language' : 'paint-brush';
    return { entry, installed, info, icon, incompatible, update: newer && !incompatible };
}
type Item = ReturnType<typeof item>;

function Refresh({ state, registry, onChecked }: Runtime & { onChecked?(): void }) {
    return state.configured && <button type="button" class="pill" disabled={!state.ready || state.busy}
        onClick={() => void registry.refresh().then(onChecked)}>
        <Icon name="sync-alt" />{t('Check for updates')}
    </button>;
}

function OfficialList({ runtime, host, rows }: { runtime: Runtime; host: Host; rows: Item[] }) {
    const { state, activeId } = runtime;
    const { view, selected, open } = host;
    const installedView = view === 'installed';
    const [checked, setChecked] = useState(false);
    const error = !selected && state.error;
    const notice = !state.ready ? t('Loading…') : state.busy ? t('Checking for updates…')
        : !rows.length ? t('No official packs installed.')
        : checked && !rows.some(row => row.update) ? t('No updates available.') : undefined;
    const list = (title: string, id: string, items: Item[]) => <section aria-labelledby={id}>
        <div class="official-summary__bar official-group">
            <h2 class="group-title" id={id}>{title}</h2>
            {installedView && !selected && <Refresh {...runtime} onChecked={() => setChecked(true)} />}
        </div>
        {installedView && !selected && !error && notice && <p class="extensions__policy muted" role="status">{notice}</p>}
        {installedView && error && <p role="alert" class="extension-error">{errorMessage(error)}</p>}
        {items.length > 0 && <Card class="extension-list official-list">
            {items.map(({ info, icon, installed, incompatible, update }) => {
                const active = installed?.enabled && activeId(info.kind) === info.id;
                const status = incompatible ? t('Requires an app update') : update ? t('Update available')
                    : !installed ? undefined : !installed.enabled ? t('Disabled') : active ? t('Applied') : t('Enabled');
                const type = info.kind === 'language' ? t('Language') : t('Theme');
                const version = update && installed ? 'v' + installed.pack.version + ' → v' + info.version
                    : 'v' + (installedView && installed ? installed.pack.version : info.version);
                return <ActionRow key={info.id} icon={icon} label={info.name} meta={version}
                    descriptionId={info.id} aria-label={info.name} aria-pressed={selected === info.id}
                    aria-describedby={info.id + '-meta ' + info.id + '-description'}
                    detail={update ? <strong class="official-update">{status}</strong> : status ? type + ' · ' + status : info.notes}
                    onClick={event => open(info.id, event.currentTarget)}>
                    <Icon name={update ? 'download' : active ? 'check' : 'forward'} />
                </ActionRow>;
            })}
        </Card>}
    </section>;

    if (installedView) {
        if (!state.configured && !rows.length && !error) return null;
        return list(t('Official'), 'official-installed', rows);
    }
    return <>
        <section class="official-summary">
            <div class="official-summary__bar">
                <h2><Icon name="certificate" size={20} />{t('Official KeeWebX packs')}</h2>
                {!selected && <Refresh {...runtime} />}
            </div>
            {!state.configured ? <p class="muted">{t('The official marketplace is unavailable in this build.')}</p>
                : !error && (!selected || !rows.length) && <p class="muted" role="status">
                    {!state.ready || state.busy ? t('Checking for updates…')
                        : rows.length ? t('Enabled packs update automatically by default.')
                        : t('No additional extensions available.')}
                </p>}
            {error && <p role="alert" class="extension-error">{errorMessage(error)}</p>}
        </section>
        {(['language', 'theme'] as const).map(kind => {
            const group = rows.filter(row => row.info.kind === kind);
            return group.length > 0 && list(kind === 'language' ? t('Languages') : t('Themes'), 'official-' + kind, group);
        })}
    </>;
}

const headingId = 'official-pack-heading';
function OfficialDetail({ runtime, row, back }: { runtime: Runtime; row?: Item; back(): void }) {
    const { registry, apply, activeId, state } = runtime;
    const [removing, setRemoving] = useState(false);
    const heading = useRef<HTMLHeadingElement>(null);
    const installed = row?.installed;
    const active = installed?.enabled && activeId(installed.pack.kind) === installed.pack.id;
    const { busy, error } = state;
    useLayoutEffect(() => {
        // Keep focus in the panel when installing or updating replaces the primary action.
        if (removing && !installed) back();
        else if (document.activeElement === document.body) heading.current?.focus();
    }, [installed?.pack.version, active]);
    if (!row) return <>
        <h2 id={headingId}>{t('Unavailable')}</h2>
        {error && <p role="alert" class="extension-error">{errorMessage(error)}</p>}
        <Refresh {...runtime} />
    </>;
    const { info, icon, entry, update, incompatible } = row;
    const { id, kind } = info;
    return <>
        <div class="extensions__detail-heading official-heading">
            <IconTile name={icon} size={23} />
            <div>
                <h2 id={headingId} ref={heading} tabIndex={-1}>{info.name}</h2>
                <p class="muted">{kind === 'language' ? t('Language') : t('Theme')} · KeeWebX</p>
            </div>
            <span class="extension-label"><Icon name="certificate" />{t('Official')}</span>
        </div>
        <div class="extensions__actions">
            {entry && (!installed || update) && !incompatible &&
                <button type="button" class="pill pill--primary" disabled={busy} onClick={() => void registry.install(id)}>
                    <Icon name="download" />{installed ? t('Update') : t('Install')}
                </button>}
            {installed && (active ? <span role="status" class="official-applied"><Icon name="check" />{t('Applied')}</span>
                : <button type="button" class={update ? 'pill' : 'pill pill--primary'}
                    disabled={busy || !installed.enabled} onClick={() => void apply(id)}>
                    {kind === 'language' ? t('Use language') : t('Apply theme')}
                </button>)}
        </div>
        {incompatible && <p role="status" class="extension-error">{t('Requires an app update')}</p>}
        {!removing && error && <p role="alert" class="extension-error">{errorMessage(error)}</p>}
        <dl class="extensions__metadata">
            <div><dt>{t('Installed version')}</dt><dd>{installed ? 'v' + installed.pack.version : t('Not installed')}</dd></div>
            <div><dt>{t('Available version')}</dt><dd>{entry ? 'v' + entry.version : t('Unavailable')}</dd></div>
            {info.minHostVersion && <div><dt>{t('Minimum app version')}</dt><dd>{info.minHostVersion}</dd></div>}
        </dl>
        <div class="official-notes">
            <h3>{t('Release notes')} · v{info.version}</h3>
            <p>{info.notes}</p>
        </div>
        {installed && <>
            <Switch name={t('Enabled')} checked={installed.enabled} disabled={busy} onChange={checked => {
                void registry.setEnabled(id, checked);
                return installed.enabled;
            }} />
            <Switch name={t('Automatic updates')} checked={installed.autoUpdate} disabled={busy} onChange={checked => {
                void registry.setAutoUpdate(id, checked);
                return installed.autoUpdate;
            }} />
        </>}
        {installed?.canRollback && installed.autoUpdate &&
            <p class="muted extensions__policy" id="official-rollback-policy">
                {t('Rolling back turns off automatic updates for this pack.')}
            </p>}
        <div class="extensions__actions official-maintenance">
            <Refresh {...runtime} />
            {installed?.canRollback && <button type="button" class="pill" disabled={busy}
                aria-describedby={installed.autoUpdate ? 'official-rollback-policy' : undefined}
                onClick={() => void registry.rollback(id)}>{t('Roll back')}</button>}
            {installed && <button type="button" class="pill pill--danger" disabled={busy}
                onClick={() => setRemoving(true)}>{t('Uninstall')}</button>}
        </div>
        {removing && installed && <PromptDialog title={t('Uninstall pack?')} icon="trash" confirmLabel={t('Uninstall')}
            disabled={busy} cancelDisabled={busy} cancel={() => setRemoving(false)}
            confirm={() => void registry.uninstall(id)}>
            <p>{t('Remove {} from this browser?', installed.pack.name)}</p>
            {error && <p class="extension-error" role="alert">{errorMessage(error)}</p>}
        </PromptDialog>}
    </>;
}

export function useOfficialPanels(host: Host) {
    const runtime = useOfficialPacks();
    const { state, registry } = runtime;
    useEffect(() => {
        if (host.view === 'browse' && state.configured && state.ready && !state.busy) void registry.refresh();
    }, [host.view, state.ready, state.configured, registry]);

    const installed = new Map(state.installed.map(record => [record.pack.id, record]));
    const catalog = new Map(state.catalog.map(entry => [entry.id, entry]));
    const local = state.installed.map(record => item(catalog.get(record.pack.id), record))
        .sort((a, b) => Number(b.update) - Number(a.update));
    const rows = host.view === 'installed' ? local : state.catalog.map(entry => item(entry, installed.get(entry.id)));
    const id = host.selected;
    const row = id && (installed.has(id) || catalog.has(id)) ? item(catalog.get(id), installed.get(id)) : undefined;
    return {
        first: host.view === 'installed' && local.length > 0,
        count: local.filter(row => row.update).length,
        list: <OfficialList runtime={runtime} host={host} rows={rows} />,
        detail: id ? { headingId, content: <OfficialDetail key={id} row={row} runtime={runtime} back={host.back} /> } : undefined
    };
}
