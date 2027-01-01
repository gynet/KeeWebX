import { useEffect, useRef, useState } from 'preact/hooks';
import { Events } from 'framework/events';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import { PromptDialog } from 'app/prompt-dialog';
import { vaultDisplayName } from 'app/vault-location';
import { t } from 'app/i18n';
import { permitsLookupOrigin, serveDirectFill } from '@keewebx/connect-sdk/mesh/provider';
import { AppFillApproval } from './approval';
import { KdbxFillSource } from './kdbx';
import { serveKdbxLookup } from './kdbx-lookup';
import { LookupInactive } from './lookup';
import { allowVaultSearch } from './lookup-budget';
import { guardedChannel, serveDirectories } from './directory';
import { remindersFor } from './reminders';
import { LookupWake } from './wake';
import { acceptsSite, betaDemo, betaOrigin, browserScope } from './beta';
import { useAutofillHost, type Surface } from './autofill';

interface Review {
    origin: string;
    client: string;
    title?: string;
    account: string;
    vault: string;
    answer(allow: boolean): void;
}

type Notice = 'access' | 'missing' | 'ambiguous';

function explanation(reason: Notice) {
    if (reason === 'access') return t('No open, saved vault allows this browser.') + ' ' +
        t('Ask the vault owner to open Mesh → Devices → Mesh members → Manage autofill access.');
    if (reason === 'ambiguous') return t('More than one matching test login for {}.', betaDemo) + ' ' +
        t('Keep only one matching test login in the allowed vaults.');
    return t('No eligible test login for {}.', betaDemo) + ' ' +
        t('Use this exact URL, a username and a protected test password. Enable search and Auto-Type.');
}

// One listener per restricted identity. No background unlocks. The app can
// answer while the panel is closed, but only in a visible, unlocked workspace.
class AutofillService {
    private readonly stop = new AbortController();
    private readonly signal: AbortSignal;
    private lookupStop?: AbortController;
    private pending?: Review;

    constructor(private readonly model: AppModel, private readonly host: AutofillHost, private readonly wake: LookupWake,
        private readonly display: (review?: Review) => void, private readonly notify: (reason: Notice) => void) {
        this.signal = AbortSignal.any([this.stop.signal, host.signal]);
        this.signal.addEventListener('abort', this.cancel, { once: true });
        for (const link of host.clients) if (link.origin === betaOrigin) void this.listen(link);
        this.refreshLookups();
        if (host.owner) void serveDirectories(host, this.signal, this.current);
    }

    private readonly current = () => !this.signal.aborted && !document.hidden && getSessionAccess(this.model).state === 'open';
    private readonly cancel = () => this.pending?.answer(false);
    close() { this.stop.abort(); }

    private review(link: AutofillLink, origin: string, account: string, vault: string, signal: AbortSignal, title?: string) {
        return new Promise<boolean>(resolve => {
            if (!permitsLookupOrigin(link.origin, origin) || this.pending || signal.aborted || !this.current()) return resolve(false);
            const deny = () => prompt.answer(false);
            const prompt: Review = {
                origin, client: link.clientKey.slice(-10), account, vault, title,
                answer: allow => {
                    if (this.pending !== prompt) return;
                    signal.removeEventListener('abort', deny);
                    this.pending = undefined;
                    this.display();
                    resolve(allow && !signal.aborted && this.current() && document.hasFocus());
                }
            };
            this.pending = prompt;
            signal.addEventListener('abort', deny, { once: true });
            this.display(prompt);
        });
    }

    private async approve(link: AutofillLink, request: Parameters<AppFillApproval['decide']>[0], active: AbortSignal) {
        const { host, model } = this;
        const signal = AbortSignal.any([this.signal, active]);
        await host.verify();
        if (request.peerKey !== link.clientKey || request.origin !== betaOrigin || link.origin !== betaOrigin ||
            signal.aborted || document.hidden || this.pending || getSessionAccess(model).state !== 'open') return null;
        const files = [...model.files].filter(file => file.active && !file.demo);
        if (!allowVaultSearch(request.peerKey, files.length)) return null;
        const matches = [];
        let allowed = false, ambiguous = false;
        for (const file of files) {
            signal.throwIfAborted();
            if (!await host.allows(file, link.admission).catch(() => false)) continue;
            allowed = true;
            const db = file.db;
            const stamp = file.editSeq;
            const current = () => !signal.aborted && !document.hidden && model.files.includes(file) &&
                file.active && file.db === db && file.editSeq === stamp;
            const source = new KdbxFillSource(() => current() ? db : undefined, betaOrigin);
            if (source.select(betaOrigin)) matches.push({ current, source, file });
            if (source.ambiguous) ambiguous = true;
        }
        // One denial on the wire. Only the unlocked App can explain it. A duplicate
        // within one vault also rules out silently choosing a different vault.
        if (ambiguous || matches.length !== 1) {
            if (!signal.aborted && !this.pending && !document.hidden && getSessionAccess(model).state === 'open' &&
                files.every(file => file.active && model.files.includes(file)) && !document.querySelector('dialog[open]')) {
                this.notify(!allowed ? 'access' : ambiguous || matches.length ? 'ambiguous' : 'missing');
            }
            return null;
        }
        const { current, source, file } = matches[0];
        const approval = new AppFillApproval({
            epoch: () => Number(!current()),
            permits: (peer, origin) => current() && peer === link.clientKey && origin === link.origin,
            select: origin => source.select(origin),
            confirm: async (_request, pin, cancel) => {
                if (!current() || !await this.review(link, request.origin, pin.account, vaultDisplayName(model, file), cancel)) return false;
                await host.verify();
                return current() && await host.allows(file, link.admission);
            },
            read: pin => source.read(pin)
        });
        return approval.decide(request, signal);
    }

    // A saved vault may become eligible again without a grant change. Renew
    // only the lookup sessions, leaving direct fills and the directory alone.
    refreshLookups() {
        this.lookupStop?.abort();
        if (!this.current()) return;
        this.lookupStop = new AbortController();
        const signal = AbortSignal.any([this.signal, this.lookupStop.signal]);
        for (const link of this.host.clients) {
            if (acceptsSite(link.origin)) void this.listenLookup(link, signal);
        }
    }

    private async listenLookup(link: AutofillLink, signal: AbortSignal) {
        // A picker refresh can follow a completed list immediately. Each
        // session needs its own lease. Only transport failures need a delay.
        while (!signal.aborted && this.current()) {
            try {
                await serveKdbxLookup(this.host, link.admission, signal, {
                    ready: link.origin === browserScope ? (active, current) =>
                        this.wake.bind(link.admission, active, () => this.current() && current()) : undefined,
                    // The local display suffix can reveal other open, unshared vaults.
                    name: file => file.name,
                    reminders: link.origin === browserScope ? remindersFor(link) : undefined,
                    confirm: async (row, active) => row.clientKey === link.clientKey &&
                        this.review(link, row.origin, row.username, row.vaultName, active, row.title)
                });
            } catch (error) {
                if (signal.aborted || error instanceof LookupInactive) return;
                await this.wake.delay(link.admission, signal);
            }
        }
    }

    private async listen(link: AutofillLink) {
        const { host, signal, current } = this;
        const channel = guardedChannel(host, current);
        while (current()) {
            try { await host.verify(); }
            catch {
                if (!signal.aborted) window.dispatchEvent(new Event('keewebx-mesh-autofill-changed'));
                return;
            }
            try {
                const outcome = await serveDirectFill({
                    ...channel, identity: host.identity, link, signal, current,
                    allowOrigin: origin => origin === betaOrigin,
                    approve: (request, active) => this.approve(link, request, active)
                });
                // The browser can request a fill immediately after a signed pong.
                if (outcome === 'presence') continue;
            } catch { /* Never echo remote errors, requests or account details. */ }
            if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1200));
        }
    }
}

export function AutofillListener(props: Surface) {
    const { host } = useAutofillHost(props);
    const [review, display] = useState<Review>();
    const [notice, setNotice] = useState<Notice>();
    const recent = useRef(new Map<Notice, number>());
    const { model } = props;
    useEffect(() => {
        if (!notice) return;
        const timer = setTimeout(() => setNotice(undefined), 12_000);
        return () => clearTimeout(timer);
    }, [notice]);
    useEffect(() => {
        if (!host || !host.clients.length) return;
        const wake = new LookupWake(host);
        let workers: ServiceWorkerContainer | undefined;
        try {
            workers = globalThis.navigator?.serviceWorker;
            workers?.addEventListener('message', wake.receive);
        } catch { /* Disabled service workers do not disable foreground lookup. */ }
        let service: AutofillService | undefined;
        const stop = () => {
            service?.close();
            service = undefined;
            display(undefined);
            setNotice(undefined);
        };
        const notify = (reason: Notice) => {
            const now = performance.now();
            if (now < (recent.current.get(reason) ?? 0)) return;
            recent.current.set(reason, now + 30_000);
            setNotice(reason);
        };
        const access = getSessionAccess(model);
        const visible = () => {
            if (document.hidden || access.state !== 'open') stop();
            else if (!service && !host.signal.aborted) service = new AutofillService(model, host, wake, prompt => {
                setNotice(undefined);
                display(prompt);
            }, notify);
        };
        const events = ['lock-workspace', 'user-idle', 'all-files-closed', 'one-file-closed'];
        events.forEach(name => Events.on(name, stop));
        Events.on('file-opened', visible);
        const refresh = () => service?.refreshLookups();
        Events.on('file-changed', refresh);
        Events.on('draft-changed', refresh);
        const unsubscribe = access.subscribeInvalidation(visible);
        document.addEventListener('visibilitychange', visible);
        window.addEventListener('pagehide', stop);
        window.addEventListener('pageshow', visible);
        host.signal.addEventListener('abort', stop, { once: true });
        visible();
        return () => {
            workers?.removeEventListener('message', wake.receive);
            unsubscribe();
            events.forEach(name => Events.off(name, stop));
            Events.off('file-opened', visible);
            Events.off('file-changed', refresh);
            Events.off('draft-changed', refresh);
            document.removeEventListener('visibilitychange', visible);
            window.removeEventListener('pagehide', stop);
            window.removeEventListener('pageshow', visible);
            host.signal.removeEventListener('abort', stop);
            stop();
        };
    }, [host, model]);
    if (!review) {
        if (!notice || !host || host.signal.aborted || document.hidden || getSessionAccess(model).state !== 'open') return null;
        return <div class="command-status kx-overlay" role="status" data-connect-autofill-status={notice}
            style={{ width: '380px', overflowWrap: 'anywhere', maxHeight: '35dvh', overflow: 'auto' }}>
            {explanation(notice)}{' '}
            <button type="button" class="link" onClick={() => setNotice(undefined)}>{t('Dismiss')}</button>
        </div>;
    }
    return <PromptDialog title={t('Allow one autofill?')} icon="key" cancel={() => review.answer(false)}>
        <p style={{ overflowWrap: 'anywhere' }}><bdi>{review.origin === betaOrigin ? betaDemo : review.origin}</bdi></p>
        <p>{t('Connect browser · {}', review.client)}</p>
        {review.title && <p><bdi>{review.title}</bdi></p>}
        <p><bdi>{review.vault}</bdi> · <bdi>{review.account}</bdi></p>
        <p>{review.origin === betaOrigin ? t('Use test credentials only. The page can read the filled login.') :
            t('Check the site and account. The page can read the filled login.')}</p>
        <button type="button" class="pill pill--primary" onClick={e => {
            if (e.isTrusted) review.answer(true);
        }}>{t('Allow once')}</button>
    </PromptDialog>;
}
