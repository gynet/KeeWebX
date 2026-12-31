import { useEffect, useState } from 'preact/hooks';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import { PromptDialog } from 'app/prompt-dialog';
import { vaultDisplayName } from 'app/vault-location';
import { t } from 'app/i18n';
import { serveDirectFill } from '@keewebx/connect-sdk/mesh/provider';
import { AppFillApproval, type EntryPin } from './approval';
import { KdbxFillSource } from './kdbx';
import { betaDemo, betaOrigin } from './beta';
import { useAutofillHost, type Surface } from './autofill';

interface Review {
    client: string;
    account: string;
    vault: string;
    answer(allow: boolean): void;
}

// One listener per restricted identity. No background unlocks. The app can
// answer while the panel is closed, but only in a visible, unlocked workspace.
class AutofillService {
    private readonly stop = new AbortController();
    private readonly signal: AbortSignal;
    private pending?: Review;

    constructor(private readonly model: AppModel, private readonly host: AutofillHost,
        private readonly display: (review?: Review) => void) {
        this.signal = AbortSignal.any([this.stop.signal, host.signal]);
        this.signal.addEventListener('abort', this.cancel, { once: true });
        for (const link of host.clients) void this.listen(link);
    }

    private readonly cancel = () => this.pending?.answer(false);
    close() { this.stop.abort(); }

    private review(link: AutofillLink, entry: EntryPin, vault: string, signal: AbortSignal) {
        return new Promise<boolean>(resolve => {
            if (this.pending || signal.aborted || document.hidden) return resolve(false);
            const deny = () => prompt.answer(false);
            const prompt: Review = {
                client: link.clientKey.slice(-10), account: entry.account, vault,
                answer: allow => {
                    if (this.pending !== prompt) return;
                    signal.removeEventListener('abort', deny);
                    this.pending = undefined;
                    this.display();
                    resolve(allow && !signal.aborted && !document.hidden && document.hasFocus());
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
        if (request.peerKey !== link.clientKey || request.origin !== betaOrigin || document.hidden) return null;
        const files = [...model.files].filter(file => file.active && !file.demo);
        const matches = [];
        for (const file of files) {
            signal.throwIfAborted();
            if (!await host.allows(file, link.admission).catch(() => false)) continue;
            const db = file.db;
            const stamp = file.editSeq;
            const current = () => !signal.aborted && !document.hidden && model.files.includes(file) &&
                file.active && file.db === db && file.editSeq === stamp;
            const source = new KdbxFillSource(() => current() ? db : undefined, betaOrigin);
            if (source.select(betaOrigin)) matches.push({ current, source, file });
        }
        // Never choose silently between two saved accounts.
        if (matches.length !== 1) return null;
        const { current, source, file } = matches[0];
        const approval = new AppFillApproval({
            epoch: () => Number(!current()),
            permits: (peer, origin) => current() && peer === link.clientKey && origin === link.origin,
            select: origin => source.select(origin),
            confirm: async (_request, pin, cancel) => {
                if (!current() || !await this.review(link, pin, vaultDisplayName(model, file), cancel)) return false;
                await host.verify();
                return current() && await host.allows(file, link.admission);
            },
            read: pin => source.read(pin)
        });
        return approval.decide(request, signal);
    }

    private async listen(link: AutofillLink) {
        const { host, signal } = this;
        while (!signal.aborted) {
            try { await host.verify(); }
            catch {
                if (!signal.aborted) window.dispatchEvent(new Event('keewebx-mesh-autofill-changed'));
                return;
            }
            try {
                await serveDirectFill({
                    ...host, link, signal, current: () => !signal.aborted && !document.hidden,
                    allowOrigin: origin => origin === betaOrigin,
                    approve: (request, active) => this.approve(link, request, active)
                });
            } catch { /* Never echo remote errors, requests or account details. */ }
            if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1200));
        }
    }
}

export function AutofillListener(props: Surface) {
    const { host } = useAutofillHost(props);
    const [review, display] = useState<Review>();
    const { model } = props;
    useEffect(() => {
        if (!host || !host.clients.length) return;
        let service: AutofillService | undefined;
        const stop = () => {
            service?.close();
            service = undefined;
            display(undefined);
        };
        const visible = () => {
            if (document.hidden) stop();
            else if (!service && !host.signal.aborted) service = new AutofillService(model, host, display);
        };
        const events = ['lock-workspace', 'user-idle', 'all-files-closed', 'one-file-closed'];
        events.forEach(name => Events.on(name, stop));
        Events.on('file-opened', visible);
        document.addEventListener('visibilitychange', visible);
        window.addEventListener('pagehide', stop);
        visible();
        return () => {
            events.forEach(name => Events.off(name, stop));
            Events.off('file-opened', visible);
            document.removeEventListener('visibilitychange', visible);
            window.removeEventListener('pagehide', stop);
            stop();
        };
    }, [host, model]);
    if (!review) return null;
    return <PromptDialog title={t('Allow one autofill?')} icon="key" cancel={() => review.answer(false)}>
        <p><bdi>{betaDemo}</bdi></p>
        <p>{t('Connect browser · {}', review.client)}</p>
        <p><bdi>{review.vault}</bdi> · <bdi>{review.account}</bdi></p>
        <p>{t('Use test credentials only. The page can read the filled login.')}</p>
        <button type="button" class="pill pill--primary" onClick={e => {
            if (e.isTrusted) review.answer(true);
        }}>{t('Allow once')}</button>
    </PromptDialog>;
}
