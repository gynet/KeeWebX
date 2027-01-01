import { browserScope, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import type { ReminderClient, ReminderReply } from '../../shared/connect/src/mesh/lookup-client';
import { createWebPushSender, generateWebPushIdentity, webPushAudience,
    type WebPushResult } from '../../shared/mesh/src/web-push';
import { sitesVersion } from './version';
import { editReminder, readReminders, type ReminderRecord } from '../../extensions/connect/client/mesh/profile-store';

const maxAge = 7 * 86400_000;
function fresh(record?: ReminderRecord) {
    const expires = record?.target?.expires;
    return !!expires && expires > Date.now() && expires <= Date.now() + maxAge + 60_000;
}

/** Runs only in the trusted popup. Neither a page nor its form adapter can
 * provide an endpoint, choose a sender, trigger a retry or read the keys. */
export class SiteReminders implements ReminderClient {
    private acknowledged = false;
    private readonly stop = new AbortController();
    private attempted = false;
    private readonly verified = new Set<string>();

    // A cached subscription can support a manual offline reminder. Automatic
    // fallback after a selection requires confirmation on this live lookup.
    canRemindSelection(key: string) {
        return this.verified.has(key) && !this.acknowledged && !this.attempted && this.eligible(key);
    }

    constructor(private readonly profile: ConnectProfile, private readonly directory: { readonly keys: readonly string[] },
        private readonly current: () => boolean, private readonly onReceipt: (key: string) => void,
        private readonly signal: AbortSignal,
        private readonly transport?: (url: string, init: RequestInit) => Promise<Response>) {}

    private eligible(key: string) {
        return !this.signal.aborted && this.profile.link.origin === browserScope && this.current() &&
            this.directory.keys.includes(key);
    }

    async offer(key: string) {
        if (!this.eligible(key) || !this.transport) return;
        const existing = (await readReminders(this.profile))[key];
        const created = existing ?? await generateWebPushIdentity();
        const { vapidPublicKey } = await editReminder(this.profile, key, prior => {
            if (!this.eligible(key) || (!prior && existing)) throw Error('Retired');
            return prior ?? created;
        });
        return { type: 'userscript' as const, name: 'Firefox', version: sitesVersion, vapidPublicKey };
    }

    async remember(key: string, reply: ReminderReply) {
        const { name, endpoint, expires, vapidPublicKey } = reply;
        this.verified.delete(key);
        const saved = await editReminder(this.profile, key, before => {
            if (!before || !this.eligible(key) || before.vapidPublicKey !== vapidPublicKey) throw Error('Sender changed');
            const updated = { ...before, target: endpoint ? { name, endpoint, expires } : undefined };
            if (fresh(updated) && endpoint) {
                try { webPushAudience(endpoint); return updated; } catch { /* Drop retired / unsupported bindings. */ }
            }
            return { ...before, target: undefined };
        });
        if (fresh(saved)) this.verified.add(key);
    }

    received(key: string) {
        if (!this.eligible(key)) return;
        this.acknowledged = true;
        this.stop.abort();
        this.onReceipt(key);
    }

    async targets() {
        if (!this.transport || this.profile.link.origin !== browserScope || this.acknowledged || this.attempted) return [];
        const records = await readReminders(this.profile);
        return this.directory.keys.flatMap(key => {
            const record = records[key];
            return this.eligible(key) && fresh(record) ?
                [{ key, label: record.target!.name + ' · ' + key.slice(-10) }] : [];
        });
    }

    async wake(key: string): Promise<WebPushResult> {
        if (this.attempted) return 'duplicate';
        this.attempted = true;
        const current = () => !this.acknowledged && this.eligible(key);
        const send = this.transport;
        if (!current() || !send) return 'revoked';
        try {
            const now = Date.now();
            let throttled = false;
            const record = await editReminder(this.profile, key, before => {
                if (!before || !fresh(before) || !current()) throw Error('Unbound');
                throttled = !!before.sent && before.sent + 30_000 > now;
                return throttled ? before : { ...before, sent: now };
            });
            if (throttled) return 'throttled';
            const matches = (item?: ReminderRecord) => fresh(item) && item!.sent === now &&
                item!.target!.endpoint === record.target!.endpoint && item!.vapidPublicKey === record.vapidPublicKey;
            const sender = createWebPushSender(record, {
                current,
                fetch: async (url, init) => {
                    const latest = (await readReminders(this.profile))[key];
                    if (!current() || !matches(latest) || init.signal?.aborted) throw Error('Retired');
                    // Native Fetch rejects a redirect before the second request. GM does not.
                    return send(url, { ...init, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
                }
            });
            sender.bind(record.target!.endpoint);
            const result = await sender.wake('review', AbortSignal.any([this.signal, this.stop.signal]));
            if (result === 'gone') await editReminder(this.profile, key, prior => {
                if (!prior || !matches(prior)) throw Error('Changed');
                return { ...prior, target: undefined };
            });
            return result;
        } catch { return 'unbound'; }
    }
}
