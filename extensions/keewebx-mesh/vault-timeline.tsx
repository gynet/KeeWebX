import { t } from 'app/i18n';
import { VersionTimeline, type HistoryVersion } from 'app/version-history';
import { compareVaultVersions } from 'app/vault-sync-host';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { VaultRevision } from '@keewebx/sync/revision';
import { recoveryGuard, vaultAccess } from './host';
import { activityStore, type Activity } from './revisions/activity';
import { browserSnapshots } from './revisions/snapshots';
import { cacheDb, type Device } from './store';
import './vault-timeline.css';

interface Vault {
    model: AppModel;
    file: FileModel;
    vaultId: string;
}

interface Props extends Vault {
    devices: readonly Device[];
    self?: string;
    canCompare: boolean;
    activity: readonly Activity[];
    revisions?: readonly VaultRevision[];
}

async function compare({ model, file, vaultId }: Vault, source: 'activity' | 'revision',
    beforeId: string, afterId: string, signal: AbortSignal) {
    const current = recoveryGuard(model, file, () => signal.throwIfAborted());
    const db = await cacheDb();
    current();
    const journal = activityStore(file.id, vaultId);
    const snapshots = browserSnapshots(db, file.id, vaultId, current);
    async function read(id: string) {
        if (source === 'activity') return journal.read(db, id, current);
        const copy = await snapshots.read(vaultId, id);
        if (!copy) throw Error('Missing version');
        return { bytes: copy.bytes, head: copy.revision.contentHash };
    }
    const [before, after] = await Promise.all([read(beforeId), read(afterId)]);
    current();
    return compareVaultVersions(model, file, vaultAccess(model, file.id, current), before, after);
}

export function VaultTimeline({ model, file, vaultId, devices, self, canCompare, activity, revisions = [] }: Props) {
    const vault = { model, file, vaultId };
    const names = new Map(devices.map(device => [device.key, device.name]));
    function editor(key?: string) {
        if (key && key === self) return t('This device');
        return (key && names.get(key)) || t('Unknown device');
    }

    // Keep commit order even when device clocks disagree. A delivery peer
    // isn't necessarily the editor. Without an origin we know only receipt time.
    const seen = new Set<string>();
    const versions: HistoryVersion[] = activity.map(({ head, prior, origin, kind, recorded }, index) => {
        if (origin) seen.add(head + origin.deviceId);
        return {
            id: [vaultId, prior, head, index].join('/'),
            title: editor(origin?.deviceId),
            timestamp: origin?.timestamp ?? recorded,
            caption: !origin ? t('Recorded') : kind === 'merge' ? t('Merged') : undefined,
            compare: signal => compare(vault, 'activity', prior, head, signal),
            comparisonNote: t('Compared with the previous available version. This may include edits from other devices.')
        };
    });

    // Saves can also have a publication record. Include the remaining
    // branches separately, using only explicit parents for comparisons.
    const known = new Set(revisions.map(row => row.revisionId));
    const other = revisions.filter(row => !seen.has(row.contentHash + row.deviceId))
        .sort((a, b) => b.timestamp - a.timestamp);
    for (const { revisionId, deviceId, timestamp, parents } of other) {
        versions.push({
            id: revisionId,
            title: editor(deviceId),
            timestamp,
            section: activity.length && versions.length === activity.length ? t('Other saved versions') : undefined,
            caption: parents.length > 1 ? t('Merged') : undefined,
            compare: known.has(parents[0]) ? signal => compare(vault, 'revision', parents[0], revisionId, signal) : undefined,
            comparisonNote: parents.length > 1 ? t('Compared with the first parent of this merge.') : undefined
        });
    }
    return <>
        {!canCompare && versions.some(version => version.compare) && <small>{t('Save the vault to compare versions.')}</small>}
        <VersionTimeline versions={versions} canCompare={canCompare} />
    </>;
}
