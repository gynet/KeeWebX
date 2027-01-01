import { t } from 'app/i18n';
import { NotificationControl } from 'app/extension-host/notification-control';
import type { AppModel } from 'models/app-model';
import { sameLink } from './device-groups';
import { headlessPeer } from './headless-subscriptions';
import { deviceDirectory, type Device } from './store';
import { runtime } from './runtime';

export function HeadlessNotificationSettings({ device, model }: { device: Device; model: AppModel }) {
    const peer = headlessPeer(device);
    if (!peer) return null;
    async function verify() {
        const directory = await deviceDirectory();
        if (directory.network.phase !== 'joined' || !directory.devices.some(d => d.roster && sameLink(device, d))) {
            throw Error('Pairing ended');
        }
    }
    return <NotificationControl peer={peer} verify={verify}
        refresh={() => runtime(model).peerSessions.broadcastRoster()}
        hint={t('This node can send reminders after it receives this subscription.')} />;
}
