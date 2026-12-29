import { useEffect, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { ActionRow } from 'ui-kit/components';
import { t } from 'app/i18n';
import { canAccessDevices } from './host';
import { hasLegacyLinks } from './store';
import { runtime } from './runtime';

// A shortcut for profiles still using direct links. The old ID never starts
// another provider, adopts devices into Mesh or changes any sharing grants.
export function LegacyDeviceSyncEntry({ model, onOpen }: {
    model: AppModel; onOpen(trigger: HTMLButtonElement): void;
}) {
    const sync = runtime(model);
    const access = getSessionAccess(model);
    const [version, setVersion] = useState(sync.deviceListVersion);
    const [visible, setVisible] = useState(false);
    useEffect(() => sync.subscribe(() => setVersion(sync.deviceListVersion)), [sync]);
    useEffect(() => {
        if (!canAccessDevices(model)) return;
        const epoch = access.epoch;
        let active = true;
        const stop = access.subscribeInvalidation(() => setVisible(false));
        void hasLegacyLinks().then(found => {
            if (active && access.isCurrent(epoch) && version === sync.deviceListVersion) setVisible(found);
        }, () => { if (active) setVisible(false); });
        return () => { active = false; stop(); };
    }, [model, sync, version, access, access.epoch]);
    if (!visible || !canAccessDevices(model)) return null;
    const id = 'core.device-sync';
    const label = t('Device Sync · Deprecated');
    return <ActionRow icon="sync-alt" label={label} aria-label={label}
        descriptionId={id} aria-describedby={id + '-description'}
        detail={t('Manage your existing device links in Mesh.')}
        onClick={event => onOpen(event.currentTarget)} />;
}
