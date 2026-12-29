import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { BrowserAuth } from '@keewebx/browser-auth';
import type { RemoteConnection, RemoteStorage, RemoteUnlockOptions } from 'app/extension-host/storage-contribution';
import { IconTile } from 'ui-kit/components';
import { Storage } from 'storage';
import { t } from 'app/i18n';
import { webDavExtension } from './metadata';
import { webDavAddress } from './address';
import { WebDavTransportError } from './errors';
import { savedAuth, SignInLinks, useWebDavFields } from './browser-auth';
import { webDavError } from './webdav-error';
import { WebDavConnectionHelp } from './webdav-connection-help';
import { WebDavSaveAs } from './webdav-save-as';
import { WebDavSyncAlert, type WebDavSyncNotice, webDavSyncFailed, webDavSyncNotices } from './webdav-sync-alert';

function WebDavForm({ onNext, initialUrl, initialAuth, canCheck }: {
    initialUrl?: string; initialAuth?: BrowserAuth; canCheck(): boolean;
    onNext(connection: RemoteConnection): void;
}) {
    const { fields, url, user, password, auth, valid } = useWebDavFields(initialUrl, initialAuth);
    const [checking, setChecking] = useState(false);
    const [error, setError] = useState('');
    const [helpOpen, setHelpOpen] = useState(false);
    const help = useRef<HTMLButtonElement>(null);
    const probe = (signal: AbortSignal) => {
        if (!auth || !valid || !canCheck()) throw new Error('WebDAV request canceled');
        return Storage.webdav.testConnection(webDavAddress(url), { user, password, auth }, signal);
    };
    const pending = useRef<AbortController>(undefined);
    useLayoutEffect(() => () => pending.current?.abort(), []);
    const next = async () => {
        if (!valid || pending.current || !canCheck()) return;
        if (!auth) return onNext({ url, user, pass: password });
        const request = new AbortController();
        pending.current = request;
        setChecking(true);
        setError('');
        try {
            await probe(request.signal);
            if (!request.signal.aborted && canCheck()) onNext({ url, user, pass: password, auth });
        } catch (failure) {
            if (!request.signal.aborted) setError(webDavError(String(failure), true));
        } finally {
            pending.current = undefined;
            if (!request.signal.aborted) setChecking(false);
        }
    };
    return <><form class="card kx-card" onSubmit={event => { event.preventDefault(); void next(); }}
        onInput={() => setError('')}>
        <IconTile class="start__form-icon" name="cloud" size={26} />
        <h1 class="card__title">{t('Connect to WebDAV')}</h1>
        <p class="card__sub">{t('The address of a .kdbx file on your server')}</p>
        <fieldset class="card__form" disabled={checking}>
            {fields}
        </fieldset>
        {error && <p role="alert" class="error">{error}</p>}
        {error && auth && <button type="button" class="pill" ref={help} onClick={() => setHelpOpen(true)}>
            {t('WebDAV connection help')}
        </button>}
        <button class="pill pill--primary pill--block" id="webdav-next" disabled={!valid || checking}>
            {t(checking ? 'Testing connection…' : auth ? 'Check and continue' : 'Continue')}
        </button>
    </form>
    {helpOpen && auth && <WebDavConnectionHelp browserSession close={() => setHelpOpen(false)}
        focus={() => help.current} test={probe} />}
    </>;
}

function useWebDavUnlock({ connection, recent, busy, error, canCheck, edit }: RemoteUnlockOptions) {
    const url = connection?.url ?? recent?.path;
    const auth = connection ? connection.auth : url ? savedAuth(url, recent?.auth) : undefined;
    const [offerHelp, setOfferHelp] = useState(false);
    const [helpOpen, setHelpOpen] = useState(false);
    const help = useRef<HTMLButtonElement>(null);
    const active = !!(connection || recent);
    return {
        describeError: (message: string) => active ? webDavError(message, !!auth) : undefined,
        setFailure: (failure?: unknown) => setOfferHelp(active && failure instanceof WebDavTransportError && failure.possibleCors),
        actions: active && <>
            {offerHelp && <button ref={help} type="button" class="pill"
                onClick={() => setHelpOpen(true)}>{t('WebDAV connection help')}</button>}
            {auth && error && <SignInLinks auth={auth} retry />}
            {auth && !error && connection && <p role="status" class="unlock-card__help">{t('WebDAV connection verified. Unlock your vault to continue.')}</p>}
            {url && (error || (auth && recent)) &&
                <button type="button" class="link" disabled={busy} onClick={() => edit(url, auth)}>{t('Edit connection')}</button>}
        </>,
        // Keep the dialog outside the host's password form.
        dialog: helpOpen && <WebDavConnectionHelp browserSession={!!auth} close={() => setHelpOpen(false)}
            focus={() => help.current} test={connection ? async signal => {
                if (!canCheck()) throw new Error('WebDAV request canceled');
                const { url, user, pass } = connection;
                await Storage.webdav.testConnection(webDavAddress(url), { user, password: pass, auth }, signal);
            } : undefined} />
    };
}

export const webDavRuntime: RemoteStorage<WebDavSyncNotice> = {
    id: webDavExtension.providerId,
    action: { id: 'open-webdav', icon: 'cloud', label: () => t('Connect to WebDAV') },
    location(path) {
        try {
            return path ? t('WebDAV') + ' · ' + new URL(path).hostname : t('WebDAV');
        } catch {
            return t('WebDAV');
        }
    },
    Form: WebDavForm,
    useUnlock: useWebDavUnlock,
    SaveAs: WebDavSaveAs,
    failed: webDavSyncFailed,
    notices: webDavSyncNotices,
    Alert: WebDavSyncAlert
};
