import { useId, useLayoutEffect, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import { currentLocale, t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { Card, IconTile } from 'ui-kit/components';
import { browserKind, selfName, storedName } from './device-name';
import { browserKinds, memberAlias, memberKind, memberNameLimit, type MemberKind } from './member-state';
import { OfferOwnership } from './ownership-ui';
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
    owner?: boolean;
    ownerKey?: string;
    justPaired?: boolean;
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

type MemberOptionsProps = Pick<MembersProps, 'model' | 'owner' | 'removed' | 'failed'> & {
    device: Device;
    destinations: number;
    completeRoster: boolean;
};

function MemberOptions({ model, device, owner, destinations, completeRoster, removed, failed }: MemberOptionsProps) {
    const sync = runtime(model);
    const { ownership } = sync.peerSessions;
    const [editing, edit] = useState(false);
    const name = deviceName(device);
    const kind = memberKind(device.kind);
    if (editing) return <NameEditor name={memberAlias(device)} label={t('Device name')}
        placeholder={device.proposedName || deviceName({ key: device.key, name: '' })}
        hint={t('This label stays in this browser.')}
        save={name => sync.labelDevice(device, { name })} close={() => edit(false)} />;
    return <div class="device-sync__actions">
        {destinations > 0 && <small class="muted">
            {t('Open vaults using this device for storage · {}', String(destinations))}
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
        {owner && ownership.canOffer(device) && (completeRoster ?
            <OfferOwnership name={name} send={() => ownership.offer(device)} /> :
            <small class="muted">{t('Ownership transfer requires all paired devices to be Mesh members.')}</small>)}
        {owner && <button type="button" class="link device-sync__remove" onClick={() => {
            if (confirm(t('Remove {} from this network? Sharing and sync with this device will stop.', name))) {
                void sync.revoke(device).then(() => removed(device)).catch(failed);
            }
        }}>
            <Icon name="times-circle" size={18} />{t('Remove device')}
        </button>}
    </div>;
}

export function Members({ model, list, owner, ownerKey, justPaired, rosterVersion, version, meshVersion,
    selectedVaults, removed, failed }: MembersProps) {
    const sync = runtime(model);
    const completeRoster = list.every(device => device.roster);
    const listId = useId();
    const summaryId = useId();
    const [showMembers, setShowMembers] = useState(true);
    const [expanded, expand] = useState<string>();
    const [, refresh] = useState(0);
    useLayoutEffect(() => {
        if (justPaired) setShowMembers(true);
    }, [justPaired]);
    useLayoutEffect(() => {
        // The session emits only on first contact and when the displayed minute changes.
        return sync.peerSessions.onLastSeen(() => refresh(n => n + 1));
    }, [sync]);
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
                    const alias = memberAlias(device);
                    const release = version?.(device);
                    const extension = kind !== 'headless' ? meshVersion?.(device) : undefined;
                    const versionLabel = release ? `v${release}` : t('Version unknown');
                    const open = expanded === device.key;
                    const lastSeen = (open || status !== 'online') && sync.peerSessions.lastSeen(device);
                    return <div key={device.key} class="device-sync__peer">
                        <div class="device-sync__member">
                            <IconTile name={kind ? icons[kind] : 'user-lock'} size={20} />
                            <span class="device-sync__member-name">
                                <strong title={name}>{name}</strong>
                                {open && alias && device.proposedName && device.proposedName !== alias &&
                                    <span class="mesh-reported-name">{t('Reported name · {}', device.proposedName)}</span>}
                                <span class="mesh-member-meta">
                                    {ownerKey === device.key && <span class="mesh-member-owner">{t('Network owner')}</span>}
                                    {kind && <span class="device-sync__member-kind">{kindLabel(kind)}</span>}
                                    {kind === 'headless' && !device.roster && <span>{t('Paired with this device only')}</span>}
                                    <span>KeeWebX <span class="mesh-device-version" title={versionLabel}>{versionLabel}</span></span>
                                    {kind !== 'headless' && (extension || open) && <span>{t('Mesh')}{' '}
                                        <span class="mesh-extension-version">{extension ? `v${extension}` : t('Version unknown')}</span>
                                    </span>}
                                </span>
                                {lastSeen ? <LastSeen at={lastSeen} /> : null}
                            </span>
                            <small data-presence={status} title={statusLabel(status)}>
                                {status === 'online' ? t('Online') : t('Offline')}
                            </small>
                            <button type="button" class="link mesh-more" aria-label={t('Device options for {}', name)}
                                aria-expanded={open} onClick={() => expand(open ? undefined : device.key)}>
                                <Icon name={open ? 'times' : 'ellipsis-h'} size={22} />
                            </button>
                        </div>
                        {open && <MemberOptions model={model} device={device} owner={owner} completeRoster={completeRoster}
                            destinations={selectedVaults(device.key)} removed={removed} failed={failed} />}
                    </div>;
                })}
            </Card>
            {rosterVersion !== undefined && <small class="muted device-sync__roster-version">
                <Icon name="list-alt" />{t('Member list version · {}', String(rosterVersion))}
            </small>}
        </div>
    </section>;
}
