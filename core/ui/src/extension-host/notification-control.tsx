import { useEffect, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { activeSubscription, canNotify, disableNotifications, enableNotifications, notificationChange,
    senderHint, testNotification, type NotificationPeer } from './notifications';

export function NotificationControl({ peer, verify, refresh, hint }: {
    peer: NotificationPeer;
    verify(): Promise<void>;
    refresh?(): void;
    hint: string;
}) {
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [binding, setBinding] = useState(() => senderHint(peer));
    const [active, setActive] = useState(false);
    useEffect(() => {
        let live = true;
        const read = () => {
            const value = senderHint(peer);
            setBinding(value);
            if (!value?.enabled) setActive(false);
            else void activeSubscription(peer, value.key).then(sub => {
                if (live) setActive(!!sub);
            }).catch(() => { if (live) setActive(false); });
        };
        read();
        window.addEventListener(notificationChange, read);
        window.addEventListener('storage', read);
        return () => {
            live = false;
            window.removeEventListener(notificationChange, read);
            window.removeEventListener('storage', read);
        };
    }, [peer.admission]);
    if (!binding) return null;
    if (!canNotify()) return <small class="muted">{t('Notifications require a supported browser. On iPhone, open KeeWebX from the Home Screen.')}</small>;
    const change = async (event: Event, action: 'on' | 'off' | 'test') => {
        if (!event.isTrusted || busy || document.hidden) return;
        setBusy(true);
        try {
            if (action === 'off') await disableNotifications(peer);
            else if (action === 'on') await enableNotifications(peer, verify);
            else {
                await verify();
                await testNotification(peer);
            }
            refresh?.();
            setMessage(action === 'on' ? hint : action === 'test' ?
                t('Local test only. Delivery from another device is unverified.') : t('Notifications turned off.'));
        } catch {
            setMessage(action === 'off' ? t('Could not unsubscribe. Check browser settings and try again.') :
                t('Check notification permission, open an allowed vault and try again.'));
        } finally { setBusy(false); }
    };
    return <div class="device-sync__actions">
        <button type="button" class="link" disabled={busy} onClick={e => change(e, active ? 'off' : 'on')}>
            {active ? t('Turn off reminders') : t('Enable reminders on this device')}
        </button>
        {active && <button type="button" class="link" disabled={busy} onClick={e => change(e, 'test')}>
            {t('Test notification')}
        </button>}
        <small class="muted" role="status">{message || (active ? hint :
            t('Show a private reminder. Unlock and approve in KeeWebX.'))}</small>
    </div>;
}
