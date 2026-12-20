import { useId, useLayoutEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { currentLocale, t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { Card, IconTile } from 'ui-kit/components';
import { browserKind, selfName, storedName } from './device-name';
import { browserKinds, memberAlias, memberKind, memberNameLimit, type MemberKind } from './member-state';
import { runtime } from './runtime';
import type { Device } from './store';
import { deviceName, nodePresence, statusLabel } from './vault-status';

const icons = { desktop: 'desktop', mobile: 'mobile', headless: 'server' } as const;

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
            hint={t('Paired devices can see this name.')}
            save={value => { sync.renameSelf(value); }} close={() => edit(false)} /> :
            <button class="device-sync__self-edit" type="button" aria-label={t('Rename this device')}
                aria-describedby={nameId} onClick={() => edit(true)}>
                <Icon name={icons[kind]} size={20} />
                <span>{t('This device name')}</span>
                <strong id={nameId}>{selfName(kindLabel(kind))}</strong>
                <Icon name="forward" />
            </button>}
    </Card>;
}

interface MembersProps {
    model: AppModel;
    list: Device[];
    compact?: boolean;
    owner?: boolean;
    justPaired?: boolean;
    rosterVersion?: number;
    version?(device: Device): string | undefined;
    selectedVaults(key: string): number;
    removed(device: Device): void;
    failed(): void;
}

function LastSeen({ at }: { at: number }) {
    const date = new Date(at);
    const label = t('Last seen · {}', date.toLocaleString(currentLocale(), { dateStyle: 'short', timeStyle: 'short' }));
    return <time class="mesh-last-seen" dateTime={date.toISOString()} title={label}>{label}</time>;
}

export function Members({ model, list, compact, owner, justPaired, rosterVersion, version,
    selectedVaults, removed, failed }: MembersProps) {
    const sync = runtime(model);
    const listId = useId();
    const summaryId = useId();
    const [showMembers, setShowMembers] = useState(!!compact || !!justPaired);
    const [editing, edit] = useState<string>();
    const [expanded, expand] = useState<string>();
    const [, refresh] = useState(0);
    useLayoutEffect(() => {
        if (justPaired) setShowMembers(true);
    }, [justPaired]);
    useLayoutEffect(() => {
        // The session emits only on first contact and when the displayed minute changes.
        if (compact) return sync.peerSessions.onLastSeen(() => refresh(n => n + 1));
    }, [compact, sync]);
    const members = list.map(device => ({ device, status: nodePresence(model, device.key) }));
    const count = members.filter(({ status }) => status === 'online').length;
    return <section class="device-sync__devices" aria-label={t('Paired devices')}>
        <Card class="device-sync__members-heading">
            <h3>
                <button type="button" class="device-sync__members-toggle" aria-label={t('Paired devices')}
                    aria-expanded={showMembers} aria-controls={listId} aria-describedby={summaryId}
                    onClick={() => setShowMembers(value => !value)}>
                    <span>{t('Paired devices')}</span>
                    <small id={summaryId} role="status">{t('{} of {} online', String(count), String(members.length))}</small>
                    <Icon name="chevron" />
                </button>
            </h3>
        </Card>
        <div id={listId} class="device-sync__member-list" hidden={!showMembers}>
            <Card class="device-sync__member-rows">
                {members.map(({ device, status }) => {
                    const kind = memberKind(device.kind);
                    const name = deviceName(device);
                    const release = version?.(device);
                    const versionLabel = release ? `v${release}` : t('Version unknown');
                    const destinations = selectedVaults(device.key);
                    const open = expanded === device.key;
                    const lastSeen = compact && sync.peerSessions.lastSeen(device);
                    const rename = editing !== device.key && <button class="link" type="button"
                        aria-label={t('Rename {}', name)} onClick={() => edit(device.key)}>
                        {compact && <Icon name="edit" size={18} />}{t('Rename')}
                    </button>;
                    const remove = owner && <button type="button" class="link device-sync__remove" onClick={() => {
                        if (confirm(t('Remove {} from this network? Sharing and sync with this device will stop.', name))) {
                            void sync.revoke(device).then(() => removed(device)).catch(failed);
                        }
                    }}>
                        {compact && <Icon name="times-circle" size={18} />}{t('Remove device')}
                    </button>;
                    return <div key={device.key} class="device-sync__peer">
                        <div class="device-sync__member">
                            <IconTile name={kind ? icons[kind] : 'user-lock'} size={20} />
                            <span class="device-sync__member-name">
                                <strong title={compact ? name : undefined}>{name}</strong>
                                {!compact && rename}
                                <span class="mesh-member-meta">
                                    {compact && kind && <>{kindLabel(kind)} · </>}
                                    <span class="mesh-device-version" title={versionLabel}>{versionLabel}</span>
                                </span>
                                {lastSeen ? <LastSeen at={lastSeen} /> : null}
                            </span>
                            <small data-presence={status}>{compact && status !== 'online' ? t('Offline') : statusLabel(status)}</small>
                            {compact ? <button type="button" class="link mesh-more" aria-label={t('Device options for {}', name)}
                                aria-expanded={open} onClick={() => { edit(undefined); expand(open ? undefined : device.key); }}>
                                <Icon name={open ? 'times' : 'ellipsis-h'} size={22} />
                            </button> : <>
                                {kind === 'headless' ? <span class="device-sync__member-kind">{kindLabel(kind)}</span> :
                                    <select class="device-sync__member-kind" aria-label={t('Device type for {}', name)} value={kind ?? ''}
                                        onChange={event => {
                                            const input = event.currentTarget.value;
                                            const value = browserKinds.find(type => type === input);
                                            event.currentTarget.value = kind ?? '';
                                            if (input && !value) return failed();
                                            void sync.labelDevice(device, { kind: value }).catch(failed);
                                        }}>
                                        <option value="">{kindLabel()}</option>
                                        {browserKinds.map(type => <option value={type} key={type}>{kindLabel(type)}</option>)}
                                    </select>}
                                {remove}
                            </>}
                        </div>
                        {compact && open && (rename || remove) && <div class="device-sync__actions">{rename}{remove}</div>}
                        {editing === device.key && <NameEditor name={memberAlias(device)} label={t('Device name')}
                            placeholder={device.proposedName || deviceName({ key: device.key, name: '' })}
                            hint={t('This label stays in this browser.')}
                            save={name => sync.labelDevice(device, { name })}
                            close={() => edit(active => active === device.key ? undefined : active)} />}
                        {!compact && destinations > 0 && <small class="muted">
                            {t('Open vaults using this device for storage · {}', String(destinations))}
                        </small>}
                    </div>;
                })}
            </Card>
            {rosterVersion !== undefined && <small class="muted device-sync__roster-version">
                <Icon name="list-alt" />{t('Member list version · {}', String(rosterVersion))}
            </small>}
        </div>
    </section>;
}
