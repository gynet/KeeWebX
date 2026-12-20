import type { ComponentChildren } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import { currentLocale, t } from './i18n';
import type { VaultVersionChange, VaultVersionField } from './vault-version-changes';
import './version-history.css';

export type { VaultVersionChange } from './vault-version-changes';

export interface HistoryVersion {
    /** Stable for one immutable comparison pair. Never rendered into the DOM. */
    id: string;
    title: ComponentChildren;
    timestamp: number;
    caption?: string;
    section?: string;
    actions?: ComponentChildren;
    compare?: (signal: AbortSignal) => Promise<VaultVersionChange[]>;
    comparisonNote?: string;
}

const versionPage = 6;
const changePage = 10;

export function VersionHeading({ version, children }: { version: HistoryVersion; children?: ComponentChildren }) {
    const date = new Date(version.timestamp);
    return <div class="vault-timeline__heading">
        <div class="vault-timeline__meta">
            <bdi class="vault-timeline__author">{version.title}</bdi>
            <small>
                {version.caption && version.caption + ' · '}
                {Number.isFinite(date.getTime()) ? <time dateTime={date.toISOString()}>
                    {date.toLocaleString(currentLocale(), { dateStyle: 'short', timeStyle: 'medium' })}
                </time> : t('Unknown time')}
            </small>
        </div>
        {version.actions}
        {children}
    </div>;
}

function ChangeList({ changes }: { changes: readonly VaultVersionChange[] }) {
    const [limit, setLimit] = useState(changePage);
    if (!changes.length) return <small>{t('No visible changes to entries, groups or vault settings.')}</small>;
    const objects = { entry: t('Entry'), group: t('Group'), vault: t('Vault') };
    const actions = {
        added: t('Added'), removed: t('Removed'), trashed: t('Moved to trash'), restored: t('Restored'),
        moved: t('Moved'), renamed: t('Renamed'), edited: t('Edited')
    };
    const labels: Record<VaultVersionField, string> = {
        title: t('Title'), username: t('Username'), password: t('Password'), url: t('URL'), notes: t('Notes'),
        otp: t('One-time password'), custom: t('Custom fields'), tags: t('Tags'), attachments: t('Attachments'),
        icon: t('Icon'), expiry: t('Expires'), settings: t('Settings')
    };
    return <>
        <ul role="list">
            {changes.slice(0, limit).map(({ object, title, kind, fields }, index) => {
                const details = fields.filter(field => kind !== 'renamed' || field !== 'title').map(field => labels[field]);
                return <li key={index}>
                    {title && <bdi>{title}</bdi>}
                    <small>{[objects[object], actions[kind], ...details].join(' · ')}</small>
                </li>;
            })}
        </ul>
        {changes.length > limit && <button class="link" type="button" onClick={() => setLimit(limit + changePage)}>
            {t('Show more changes')}
        </button>}
    </>;
}

type Compare = NonNullable<HistoryVersion['compare']>;

function Changes({ compare, note }: { compare: Compare; note?: string }) {
    const [result, setResult] = useState<VaultVersionChange[] | 'error'>();
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        async function load() {
            try {
                const changes = await compare(signal);
                if (!signal.aborted) setResult(changes);
            } catch {
                if (!signal.aborted) setResult('error');
            }
        }
        void load();
        return () => controller.abort();
    }, [compare]);
    if (result === 'error') return <small role="alert">
        {t('Cannot compare these versions. A copy may be unavailable or require a different password.')}
    </small>;
    if (!result) return <small role="status">{t('Loading…')}</small>;
    return <>
        {note && <small>{note}</small>}
        <ChangeList changes={result} />
    </>;
}

export function VersionTimeline({ versions, canCompare = true }: {
    versions: readonly HistoryVersion[]; canCompare?: boolean;
}) {
    const panelId = useId();
    const [limit, setLimit] = useState(versionPage);
    // Capture the chosen reader once. Presence, labels and other view updates
    // can change on every render and should not repeatedly re-open two vaults.
    const [selected, select] = useState<{ id: string; compare: Compare }>();
    const visible = versions.slice(0, limit);
    const active = canCompare && selected && visible.some(row => row.id === selected.id && row.compare);
    useEffect(() => {
        if (selected && !active) select(undefined);
    }, [selected, active]);
    if (!versions.length) return null;
    return <>
        <ol role="list" class="vault-timeline__versions">
            {visible.map(version => {
                const { id, section, compare, comparisonNote } = version;
                const open = !!active && selected?.id === id;
                return <li class="vault-timeline__version" key={id}>
                    {section && <small>{section}</small>}
                    <VersionHeading version={version}>
                        {compare && <button type="button" class="link vault-timeline__compare" disabled={!canCompare}
                            aria-expanded={open} aria-controls={open ? panelId : undefined}
                            onClick={() => select(open ? undefined : { id, compare })}>
                            {open ? t('Hide changes') : t('Show changes')}
                        </button>}
                    </VersionHeading>
                    {open && <div class="vault-timeline__changes" id={panelId}>
                        <Changes compare={selected.compare} note={comparisonNote} />
                    </div>}
                </li>;
            })}
        </ol>
        {versions.length > limit && <button class="link vault-timeline__more" type="button"
            onClick={() => setLimit(limit + versionPage)}>
            {t('Show more versions')}
        </button>}
    </>;
}
