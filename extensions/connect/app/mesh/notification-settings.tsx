import { useEffect, useState } from 'preact/hooks';
import { NotificationControl } from 'app/extension-host/notification-control';
import { notificationChange, senderHint } from 'app/extension-host/notifications';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { onlineBrowsers } from './reminders';

export function useClientHint(link: AutofillLink) {
    const [, refresh] = useState(0);
    useEffect(() => {
        const change = () => refresh(n => n + 1);
        window.addEventListener(notificationChange, change);
        window.addEventListener('storage', change);
        return () => {
            window.removeEventListener(notificationChange, change);
            window.removeEventListener('storage', change);
        };
    }, [link.admission]);
    const hint = senderHint(link);
    if (!hint?.name || !hint.version || (hint.type !== 'userscript' && hint.type !== 'extension')) return;
    return { name: hint.name, version: hint.version, clientType: hint.type,
        online: onlineBrowsers.has(link.admission), capabilities: ['push.send.v1'] };
}

export function NotificationSettings({ host, link }: { host: AutofillHost; link: AutofillLink }) {
    async function verify() {
        const stop = new AbortController();
        try {
            const lease = await host.lookup(link.admission, stop.signal);
            await lease.verify();
            if (lease.link.clientKey !== link.clientKey || !lease.current()) throw Error('Admission changed');
        } finally { stop.abort(); }
    }
    if (!senderHint(link)) return <small class="muted">{t('To set up reminders, allow autofill and find logins from this browser once.')}</small>;
    return <NotificationControl peer={link} verify={verify}
        hint={t('Find logins once while both devices are online to share the subscription.')} />;
}
