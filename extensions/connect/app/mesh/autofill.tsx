import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import type { AutofillHost, AutofillLink, AutofillPanelProps, SyncContribution } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { browser, Permissions, VaultSummary } from './vault-permissions';
import { isConnectBrowserRequest, pairConnect, temporaryConnectLink } from '@keewebx/connect-sdk/mesh/provider';
import type { ConnectMeshAccess } from '../mesh-dependency';
import { acceptsSite, betaDemo, betaOrigin, browserScope } from './beta';
import { directoryRoutes } from './directory';
import { IconTile } from 'ui-kit/components';
import { BrowserInvitation } from './scan';

export interface Surface {
    model: AppModel;
    mesh: Extract<ConnectMeshAccess, { status: 'ready' }>;
    open: NonNullable<SyncContribution['openAutofill']>;
}

const changed = 'keewebx-mesh-autofill-changed';
export function useAutofillHost({ model, mesh, open }: Surface) {
    const [host, setHost] = useState<AutofillHost>();
    const [unavailable, setUnavailable] = useState(false);
    const [version, update] = useState(0);
    useEffect(() => {
        const stop = new AbortController();
        const signal = AbortSignal.any([stop.signal, mesh.signal]);
        const refresh = () => {
            if (signal.aborted) return;
            stop.abort();
            setHost(undefined);
            update(n => n + 1);
        };
        window.addEventListener(changed, refresh, { signal });
        const events = ['file-opened', 'one-file-closed', 'all-files-closed'];
        events.forEach(name => Events.on(name, refresh));
        window.addEventListener('storage', event => {
            if (event.key === changed || !event.key) refresh();
        }, { signal });
        let retry: ReturnType<typeof setTimeout> | undefined;
        async function read(retryOnce: boolean) {
            try {
                const next = await open(model, signal);
                if (signal.aborted) return;
                setHost(next);
                setUnavailable(false);
            } catch {
                if (signal.aborted) return;
                setHost(undefined);
                if (retryOnce) retry = setTimeout(() => void read(false), 1200);
                else {
                    setUnavailable(true);
                    window.addEventListener('focus', refresh, { signal, once: true });
                }
            }
        }
        void read(true);
        return () => {
            clearTimeout(retry);
            stop.abort();
            events.forEach(name => Events.off(name, refresh));
        };
    }, [model, mesh.signal, open, version]);
    return { host: host?.signal.aborted ? undefined : host, unavailable };
}

const live = (event: Event) => event.isTrusted && !document.hidden && document.hasFocus();
function TestUrl() {
    return <small class="connect-test-url">{t('For this Beta, set each test entry’s URL to this exact address, including the path.')}
        <span dir="ltr">{betaDemo}</span>
    </small>;
}

type Step = 'pair' | 'saving' | 'done';
interface Decision { code: string; answer(yes: boolean): void }

function BrowserPair({ surface, busy, suspended, registerPairing, vaults, directory }: AutofillPanelProps & { surface: Surface }) {
    const { model, mesh } = surface;
    const [step, move] = useState<Step>('pair');
    const [qr, show] = useState('');
    const [decision, decide] = useState<Decision>();
    const [status, report] = useState('');
    const [attempt, begin] = useState<AbortController>();
    const [paired, setPaired] = useState<string>();
    const [editing, edit] = useState<string>();
    const [remove, select] = useState<string>();
    const { host, unavailable } = useAutofillHost(surface);
    const pairedCount = host?.clients.length ?? 0;
    useLayoutEffect(() => {
        directory?.({ paired: pairedCount, pairing: !!attempt, unavailable });
        return () => directory?.(undefined);
    }, [directory, pairedCount, !!attempt, unavailable]);
    const session = useRef<AbortController | undefined>(undefined);
    useEffect(() => () => { session.current?.abort(); busy?.(false); }, [busy]);
    // Offer one action to the Mesh device chooser. Keep admission, trust checks
    // and the abortable pairing session on the Connect side of the contract.
    useLayoutEffect(() => {
        if (!registerPairing || !host?.owner || attempt) return;
        const active = host;
        async function verify(networkId: string, ownerKey: string, clientKey: string) {
            if (session.current || active.atBrowserLimit || mesh.signal.aborted || active.signal.aborted ||
                active.networkId !== networkId || active.identity.publicKey !== ownerKey ||
                active.clients.some(c => c.clientKey === clientKey) || active.providers.includes(clientKey)) {
                throw Error('Restricted pairing unavailable');
            }
            await active.verify();
        }
        registerPairing({
            origin: betaOrigin, acceptsSite, verify,
            async register(secret, networkId, ownerKey, clientKey, current, origin) {
                if (!acceptsSite(origin)) throw Error('Invalid site');
                await verify(networkId, ownerKey, clientKey);
                const link = await temporaryConnectLink(secret, networkId, ownerKey, clientKey, origin);
                const routes = await directoryRoutes(active, link);
                if (!current() || session.current || document.hidden) throw Error('Pairing expired');
                await active.register(link, routes, current);
                return () => {
                    if (session.current || mesh.signal.aborted) return;
                    session.current = new AbortController();
                    begin(session.current);
                    connected(link);
                };
            },
            disabled: host.atBrowserLimit,
            accepts: isConnectBrowserRequest,
            start(event, request) {
                if (!live(event) || session.current || host.signal.aborted || mesh.signal.aborted ||
                    host.atBrowserLimit || !isConnectBrowserRequest(request)) return false;
                session.current = new AbortController();
                begin(session.current);
                busy?.(true);
                void pair(session.current, request);
                return true;
            }
        });
        return () => registerPairing(undefined);
    }, [host, attempt, registerPairing, mesh.signal, busy]);
    function close() {
        session.current?.abort();
        session.current = undefined;
        busy?.(false);
        show('');
        decide(undefined);
        begin(undefined);
        setPaired(undefined);
        report('');
    }
    function connected(link: AutofillLink) {
        setPaired(link.admission);
        report(t('Browser connected. Choose which vaults it can request logins from.'));
        move('done');
        busy?.(false);
    }
    async function pair(job: AbortController, request?: string) {
        if (!host?.owner || session.current !== job || job.signal.aborted) return;
        const signal = AbortSignal.any([mesh.signal, job.signal]);
        move('pair');
        report(t('Waiting for the browser…'));
        try {
            const link = await pairConnect({
                ...host, origin: betaOrigin, signal, intent: { networkId: host.networkId, browserRequest: request },
                invite: text => show(text),
                confirm(code, active) {
                    show('');
                    report(t('Compare the code on both devices.'));
                    return new Promise<boolean>(resolve => {
                        const deny = () => resolve(false);
                        if (active.aborted) return deny();
                        active.addEventListener('abort', deny, { once: true });
                        decide({ code, answer(yes) {
                            active.removeEventListener('abort', deny);
                            decide(undefined);
                            report(t('Confirming the browser…'));
                            resolve(yes && !active.aborted && !signal.aborted);
                        } });
                    });
                },
                prepareAdmission: () => host.verify()
            });
            move('saving');
            const routes = await directoryRoutes(host, link);
            signal.throwIfAborted();
            await host.register(link, routes, () => !signal.aborted);
            if (!signal.aborted) connected(link);
        } catch {
            if (!signal.aborted) {
                show('');
                decide(undefined);
                move('done');
                report(t('Pairing interrupted or expired. Check both devices and retry.'));
                busy?.(false);
            }
        }
    }
    if (suspended) return null;
    const added = host?.clients.find(c => c.admission === paired);
    if (attempt) return <section class="kx-card mesh-browsers">
        <h3>{t('Connect browser')}</h3>
        <p>{t('Autofill requests only. No database, backup or network management access.')}</p>
        {added && <bdi>{browser(added)}</bdi>}
        {status && <p role="status">{status}</p>}
        {added && <button type="button" class="pill pill--primary" onClick={() => {
            close();
            edit(added.admission);
        }}>{t('Manage autofill access')}</button>}
        {qr && <>
            <BrowserInvitation text={qr} />
            <details><summary>{t('Invitation')}</summary><textarea readOnly value={qr} autoComplete="off" /></details>
        </>}
        {decision && <div>
            <p><code>{decision.code}</code></p>
            <button type="button" class="pill pill--primary" onClick={e => {
                if (live(e)) decision.answer(true);
            }}>{t('Approve browser')}</button>
        </div>}
        {step !== 'saving' && <button type="button" class="pill" onClick={close}>
            {step === 'done' ? t('Done') : t('Cancel pairing')}
        </button>}
    </section>;
    if (!host) return unavailable ?
        <p role="status">{t('Connect is waiting for the current Mesh member list. Keep KeeWebX open and try again.')}</p> : null;
    if (!host.clients.length && !status) return directory ? null :
        <p class="muted">{t('No Connect browsers paired yet.')}</p>;
    return <div class="mesh-browsers">
        {host.clients.map(link => <div class="device-sync__actions" key={link.admission}>
            <div class="device-sync__member">
                <IconTile name="key" size={20} />
                <span class="device-sync__member-name">
                    <strong><bdi>{browser(link)}</bdi></strong>
                    <span class="mesh-member-meta"><span>{t('Autofill only')}</span><span>{t('Paired')}</span></span>
                </span>
            </div>
            <VaultSummary model={model} host={host} client={link} vaults={vaults} />
            <button type="button" class="pill pill--tinted" aria-expanded={editing === link.admission}
                onClick={() => edit(editing === link.admission ? undefined : link.admission)}>
                {t('Manage autofill access')}
            </button>
            {directory && host.owner && (remove === link.admission ? <>
                <button type="button" class="pill" onClick={event => {
                    if (live(event)) void host.remove(link.admission).then(() => select(undefined))
                        .catch(() => report(t('Removal failed. Try again.')));
                }}>{t('Confirm removal')}</button>
                <button type="button" class="link" onClick={() => select(undefined)}>{t('Cancel')}</button>
            </> : <button type="button" class="link" onClick={() => select(link.admission)}>{t('Remove')}</button>)}
            {editing === link.admission && <>
                <Permissions model={model} host={host} client={link} vaults={vaults} />
                {link.origin === betaOrigin ? <TestUrl /> : link.origin === browserScope ?
                    <small>{t('Only matching accounts for the current HTTPS site are shown. Each fill requires approval.')}</small> :
                    <small>{t('Only logins with this exact HTTPS origin can be requested.')} <bdi>{link.origin}</bdi></small>}
                <small>{t('This device · {}', host.identity.publicKey.slice(-10))}</small>
            </>}
        </div>)}
        {status && <p role="status">{status}</p>}
    </div>;
}

export function AutofillPanel(props: Surface & AutofillPanelProps) {
    if (!props.file) return <BrowserPair surface={props} suspended={props.suspended}
        busy={props.busy} directory={props.directory} vaults={props.vaults} registerPairing={props.registerPairing} />;
    return <VaultPanel {...props} />;
}

function VaultPanel(props: Surface & AutofillPanelProps) {
    const { host, unavailable } = useAutofillHost(props);
    if (unavailable) return <small role="status">{t('Autofill')} · {t('Could not check access')}</small>;
    return host && props.file ? <Permissions file={props.file} host={host} model={props.model}
        readOnly={props.readOnly} compact={props.compact} /> : null;
}
