import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useState } from 'preact/hooks';
import type { BrowserDirectoryState } from 'app/extension-host/sync-contribution';
import type { AppModel } from 'models/app-model';
import { currentLocale, t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { Card, IconTile } from 'ui-kit/components';
import { connectionCacheMs, type ConnectionPath, type PathHint } from './connection-cache';
import { groupDevices } from './device-groups';
import { browserForm, browserKind, selfName, storedName } from './device-name';
import { browserKinds, memberAlias, memberIcon, memberKind, memberNameLimit, type MemberKind } from './member-state';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName, nodePresence, sessionPresence, statusLabel } from './member-presence';

function kindLabel(kind?: MemberKind) {
    switch (kind) {
        case 'desktop': return t('Desktop browser');
        case 'mobile': return t('Mobile browser');
        case 'headless': return t('Headless node');
        default: return t('Choose device type');
    }
}

interface NameEditorProps {
    name: string;
    label: string;
    placeholder: string;
    hint: string;
    save(value: string): void | Promise<void>;
    close(): void;
}

function NameEditor({ name, label, placeholder, hint, save, close }: NameEditorProps) {
    const [draft, setDraft] = useState(name);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(false);
    async function submit() {
        if (saving) return;
        setSaving(true);
        setError(false);
        try {
            await save(draft);
            close();
        } catch {
            setSaving(false);
            setError(true);
        }
    }
    return <form class="device-sync__name-editor" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <label>{label}
            <input type="text" maxLength={memberNameLimit} autoComplete="off" autoFocus disabled={saving}
                value={draft} placeholder={placeholder} onInput={e => setDraft(e.currentTarget.value)} />
        </label>
        <small class="muted">{hint}</small>
        {error && <small role="alert">{t('Could not save the device name.')}</small>}
        <div class="device-sync__actions">
            <button type="submit" class="pill pill--tinted" disabled={saving}>{t('Save name')}</button>
            <button type="button" class="link" disabled={saving} onClick={close}>{t('Cancel')}</button>
        </div>
    </form>;
}

export function ThisDevice({ model }: { model: AppModel }) {
    const sync = runtime(model);
    const kind = browserKind();
    const nameId = useId();
    const [editing, edit] = useState(false);
    return <Card class="device-sync__self">
        {editing ? <NameEditor name={storedName()} label={t('This device name')} placeholder={kindLabel(kind)}
            hint={t('Other devices can see this name.')}
            save={value => { sync.renameSelf(value); }} close={() => edit(false)} /> :
            <button class="device-sync__self-edit" type="button" aria-label={t('Rename this device')}
                aria-describedby={nameId} onClick={() => edit(true)}>
                <Icon name={memberIcon(kind, browserForm())} size={20} />
                <span>{t('This device name')}</span>
                <strong id={nameId}>{selfName(kindLabel(kind))}</strong>
                <Icon name="forward" />
            </button>}
    </Card>;
}

interface MembersProps {
    model: AppModel;
    list: Device[];
    browsers?: BrowserDirectoryState;
    owner?: boolean;
    ownerKey?: string;
    canAdmitBackup?: boolean;
    justAdded?: boolean;
    rosterVersion?: number;
    version?(device: Device): string | undefined;
    meshVersion?(device: Device): string | undefined;
    selectedVaults(key: string): number;
    removed(device: Device): void;
    failed(): void;
}

function LastSeen({ at }: { at: number }) {
    const date = new Date(at);
    const label = t('Last seen · {}', date.toLocaleString(currentLocale(), { dateStyle: 'short', timeStyle: 'short' }));
    return <time class="mesh-last-seen" dateTime={date.toISOString()} title={label}>{label}</time>;
}

function pathLabel(path: ConnectionPath) {
    return path === 'direct' ? t('Direct') : t('Relay');
}

function LastConnection({ path, at }: PathHint) {
    const [expired, setExpired] = useState<number>();
    const until = at + connectionCacheMs;
    useLayoutEffect(() => {
        const timer = setTimeout(() => setExpired(at), Math.max(0, until - Date.now()));
        return () => clearTimeout(timer);
    }, [at, until]);
    if (expired === at || Date.now() >= until) return null;
    return <span>{t('Last connection · {}', pathLabel(path))}</span>;
}

type MemberOptionsProps = Pick<MembersProps, 'model' | 'owner' | 'removed' | 'failed'> & {
    device: Device;
    destinations: number;
    localBackup: boolean;
};

function MemberOptions({ model, device, owner, destinations, localBackup, removed, failed }: MemberOptionsProps) {
    const sync = runtime(model);
    const [editing, edit] = useState(false);
    const [retrying, setRetrying] = useState<boolean>();
    const name = deviceName(device);
    const kind = memberKind(device.kind);
    const presence = sessionPresence(model, device.key);
    const retry = presence === 'disconnected' || presence === 'failed' || presence === 'discovering';
    useLayoutEffect(() => { if (!retry) setRetrying(undefined); }, [retry]);
    if (editing) return <NameEditor name={memberAlias(device)} label={t('Device name')}
        placeholder={device.proposedName || deviceName({ key: device.key, name: '' })}
        hint={t('This label stays in this browser.')}
        save={name => sync.labelDevice(device, { name })} close={() => edit(false)} />;
    return <div class="device-sync__actions">
        {destinations > 0 && <small class="muted">
            {t('Open vaults using this device for storage · {}', String(destinations))}
        </small>}
        {retry && <button type="button" class="link" onClick={() => setRetrying(sync.retryDevice(device.key))}>
            <Icon name="sync-alt" size={18} />{t('Retry connection')}
        </button>}
        {retry && retrying !== undefined && <small class="muted" role="status">
            {retrying ? t('Discovering…') : t('Mesh will retry automatically.')}
        </small>}
        {kind !== 'headless' && <select class="device-sync__member-kind" aria-label={t('Device type for {}', name)}
            value={kind ?? ''} onChange={event => {
                const input = event.currentTarget.value;
                const value = browserKinds.find(type => type === input);
                event.currentTarget.value = kind ?? '';
                if (input && !value) return failed();
                void sync.labelDevice(device, { kind: value }).catch(failed);
            }}>
            <option value="">{kindLabel()}</option>
            {browserKinds.map(type => <option value={type} key={type}>{kindLabel(type)}</option>)}
        </select>}
        <button class="link" type="button" aria-label={t('Rename {}', name)} onClick={() => edit(true)}>
            <Icon name="edit" size={18} />{t('Rename')}
        </button>
        {(owner || localBackup) && <button type="button" class="link device-sync__remove" onClick={() => {
            const prompt = localBackup ? t('Disconnect {} from this device only? Existing backups will be kept.', name) :
                t('Remove {} from this network? Sharing and sync with this device will stop.', name);
            if (confirm(prompt)) void sync.revoke(device).then(() => removed(device)).catch(failed);
        }}>
            <Icon name="times-circle" size={18} />{localBackup ? t('Disconnect backup') : t('Remove device')}
        </button>}
    </div>;
}

export function Members({ list, children, browsers, ...props }: MembersProps & { children?: ComponentChildren }) {
    const sync = runtime(props.model);
    const [expanded, expand] = useState<string>();
    const [, refresh] = useState(0);
    useLayoutEffect(() => {
        // One subscription covers all groups, including local backups.
        return sync.peerSessions.onLastSeen(() => refresh(n => n + 1));
    }, [sync]);
    const { members, backups, linked } = groupDevices(list);
    const groups = [
        { id: 'members', title: t('Mesh members'), list: members },
        { id: 'backups', title: t('Local backups'), list: backups },
        { id: 'linked', title: t('Linked devices'), list: linked }
    ] as const;
    // Keep pairing mounted even before the first browser is registered. Restricted
    // rows never enter the sync directory or its device actions and status counts.
    return <>{groups.map(({ id, title, list }) => (list.length > 0 || (id === 'members' && children)) &&
        <DeviceGroup key={id} {...props} title={title} list={list} localBackup={id === 'backups'}
            browsers={id === 'members' ? browsers : undefined}
            rosterVersion={id === 'members' ? props.rosterVersion : undefined}
            justAdded={id === 'members' && (props.justAdded || browsers?.pairing)} expanded={expanded} expand={expand}>
            {id === 'members' && children}
        </DeviceGroup>)}</>;
}

type DeviceGroupProps = MembersProps & {
    children?: ComponentChildren;
    title: string;
    localBackup: boolean;
    expanded?: string;
    expand(key?: string): void;
};

function DeviceGroup({ model, list, title, localBackup, owner, canAdmitBackup, ownerKey, justAdded, rosterVersion, version, meshVersion,
    selectedVaults, removed, failed, expanded, expand, browsers, children }: DeviceGroupProps) {
    const sync = runtime(model);
    const members = list.map(device => ({ device, status: nodePresence(model, device.key) }));
    const count = members.filter(({ status }) => status === 'online').length;
    const total = members.length + (browsers?.paired ?? 0);
    return <DeviceSection title={title} justAdded={justAdded} hidden={!total && !browsers?.pairing && !browsers?.unavailable}
        summary={browsers?.paired ? t('{} paired', String(total)) :
            members.length ? t('{} of {} online', String(count), String(members.length)) : ''}
        footer={rosterVersion !== undefined && <small class="muted device-sync__roster-version">
            <Icon name="list-alt" />{t('Member list version · {}', String(rosterVersion))}
        </small>}>
        {members.map(({ device, status }) => {
            const kind = memberKind(device.kind);
            const displayKind = kind ?? (device.reportedForm === 'tablet' ? 'mobile' : device.reportedForm);
            const name = deviceName(device);
            const alias = memberAlias(device);
            const release = version?.(device);
            const extension = kind !== 'headless' ? meshVersion?.(device) : undefined;
            const versionLabel = release ? `v${release}` : t('Version unknown');
            const open = expanded === device.key;
            const lastSeen = (open || status !== 'online') && sync.peerSessions.lastSeen(device);
            const label = statusLabel(status);
            const path = status === 'online' && sync.peerSessions.connectionPath(device);
            const recent = (status === 'disconnected' || status === 'discovering' || status === 'connecting') &&
                sync.peerSessions.recentPath(device);
            return <div key={device.key} class="device-sync__peer">
                <div class="device-sync__member">
                    <IconTile name={memberIcon(kind, device.reportedForm)} size={20} />
                    <span class="device-sync__member-name">
                        <strong title={name}>{name}</strong>
                        {open && alias && device.proposedName && device.proposedName !== alias &&
                            <span class="mesh-reported-name">{t('Reported name · {}', device.proposedName)}</span>}
                        <span class="mesh-member-meta">
                            {ownerKey === device.key && <span class="mesh-member-owner">{t('Network owner')}</span>}
                            {displayKind && <span class="device-sync__member-kind">{kindLabel(displayKind)}</span>}
                            {path && <span class="mesh-member-path">{pathLabel(path)}</span>}
                            {recent && <LastConnection {...recent} />}
                            {localBackup && <span>{t('Backs up this device only · Not a Mesh member')}</span>}
                            <span>KeeWebX <span class="mesh-device-version" title={versionLabel}>{versionLabel}</span></span>
                            {kind !== 'headless' && (extension || open) && <span>{t('Mesh')}{' '}
                                <span class="mesh-extension-version">{extension ? `v${extension}` : t('Version unknown')}</span>
                            </span>}
                        </span>
                        {lastSeen ? <LastSeen at={lastSeen} /> : null}
                    </span>
                    <small data-presence={status} title={label}>{label}</small>
                    <button type="button" class="link mesh-more" aria-label={t('Device options for {}', name)}
                        aria-expanded={open} onClick={() => expand(open ? undefined : device.key)}>
                        <Icon name={open ? 'times' : 'ellipsis-h'} size={22} />
                    </button>
                </div>
                {owner && device.roster && kind === 'headless' && sync.peerSessions.pendingConnections(device) &&
                    <small class="muted" role="status">
                        {t('Keep Mesh open until this device receives the new member connections.')}
                    </small>}
                {localBackup && canAdmitBackup && <details class="mesh-backup-setup">
                    <summary>{t('Add this backup device to Mesh')}</summary>
                    <p>{t('Check that this is its only connection. On the Headless device, stop the process and run unpair, then start with the same configuration. This removes its connections but keeps its backups.')}</p>
                    <p>{t('Keep this entry. Choose Add device → Scan QR code to scan the new code, confirm on both devices, then choose your vaults again.')}</p>
                </details>}
                {open && <MemberOptions model={model} device={device} owner={owner} localBackup={localBackup}
                    destinations={selectedVaults(device.key)} removed={removed} failed={failed} />}
            </div>;
        })}
        {children}
    </DeviceSection>;
}

function DeviceSection({ title, summary, justAdded, children, footer, hidden }: {
    title: string; summary: string; justAdded?: boolean; children: ComponentChildren; footer?: ComponentChildren; hidden: boolean;
}) {
    const listId = useId();
    const summaryId = useId();
    const [showMembers, setShowMembers] = useState(true);
    useLayoutEffect(() => {
        if (justAdded) setShowMembers(true);
    }, [justAdded]);
    return <section class="device-sync__devices" aria-label={title} hidden={hidden}>
        <Card class="device-sync__members-heading">
            <h3>
                <button type="button" class="device-sync__members-toggle" aria-label={title}
                    aria-expanded={showMembers} aria-controls={listId} aria-describedby={summaryId}
                    onClick={() => setShowMembers(value => !value)}>
                    <span>{title}</span>
                    <small id={summaryId} role="status">{summary}</small>
                    <Icon name="chevron" />
                </button>
            </h3>
        </Card>
        <div id={listId} class="device-sync__member-list" hidden={!showMembers}>
            <Card class="device-sync__member-rows">
                {children}
            </Card>
            {footer}
        </div>
    </section>;
}
