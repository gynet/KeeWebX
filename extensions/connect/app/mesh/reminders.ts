import type { ReminderProvider } from '@keewebx/connect-sdk/mesh/query-provider';
import { activeSubscription, notificationChange, observeSender, type NotificationPeer } from 'app/extension-host/notifications';

export const onlineBrowsers = new Map<string, AbortSignal>();

function receiverName() {
    const ua = navigator.userAgent;
    return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' :
        /Firefox/.test(ua) ? 'Firefox' : /Edg\//.test(ua) ? 'Edge' : /Chrome/.test(ua) ? 'Chrome' : 'KeeWebX';
}

/** Only attached to the unlocked, grant-checked Sites lookup service. A wake
 * binding lives for at most seven days without another authorized lookup. */
export function remindersFor(link: NotificationPeer): ReminderProvider {
    return {
        async receive(offer, signal) {
            const { vapidPublicKey, type, name, version } = offer;
            await observeSender(link, { key: vapidPublicKey, name, version, type }, () => !signal.aborted);
            signal.throwIfAborted();
            onlineBrowsers.set(link.admission, signal);
            const refresh = () => window.dispatchEvent(new Event(notificationChange));
            signal.addEventListener('abort', () => {
                if (onlineBrowsers.get(link.admission) === signal) onlineBrowsers.delete(link.admission);
                refresh();
            }, { once: true });
            refresh();
            const subscription = await activeSubscription(link, vapidPublicKey);
            signal.throwIfAborted();
            return { name: receiverName(), vapidPublicKey, endpoint: subscription?.endpoint ?? null,
                expires: subscription ? Math.min(Date.now() + 7 * 86400_000, subscription.expirationTime ?? Infinity) : 0 };
        }
    };
}
