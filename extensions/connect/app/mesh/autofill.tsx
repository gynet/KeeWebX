import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import type { AutofillHost, AutofillLink, AutofillPanelProps, SyncContribution } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { isConnectBrowserRequest, pairConnect, providerLink, sendDirectDirectory, temporaryConnectLink } from '@keewebx/connect-sdk/mesh/provider';
import type { ConnectMeshAccess } from '../mesh-dependency';
import { betaDemo, betaOrigin } from './beta';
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
const browser = (link: AutofillLink) => t('Connect browser · {}', link.clientKey.slice(-10));

function Permissions({ model, file, host }: { model: AppModel; file: NonNullable<AutofillPanelProps['file']>; host: AutofillHost }) {
    const [grants, render] = useState<Set<string>>();
    const [error, fail] = useState(false);
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        let active = true;
        render(undefined);
        void Promise.all(host.clients.map(async c => await host.granted(file, c.admission) ? c.admission : ''))
            .then(ids => { if (active) render(new Set(ids.filter(Boolean))); })
            .catch(() => { if (active) fail(true); });
        return () => { active = false; };
    }, [host, file]);
    if (!host.clients.length) return null;
    return <fieldset class="autofill-permissions">
        <legend>{t('Allow autofill requests')}</legend>
        <small>{t('Each fill requires approval. Browsers cannot sync or back up this database.')}</small>
        {host.clients.map(client => <label key={client.admission} class="cardlist__row">
            <span>{browser(client)}</span>
            <input type="checkbox" aria-label={t('Allow {} to request autofill from {}', browser(client), vaultDisplayName(model, file))}
                checked={!!grants?.has(client.admission)} disabled={busy || !grants}
                onChange={event => {
                    const allow = event.currentTarget.checked;
                    event.currentTarget.checked = !allow;
                    if (!live(event) || busy) return;
                    setBusy(true);
                    fail(false);
                    void host.grant(file, client.admission, allow).catch(() => fail(true)).finally(() => setBusy(false));
                }} />
        </label>)}
        {error && <small role="alert">{t('Could not change access. Save the database and try again.')}</small>}
    </fieldset>;
}

type Step = 'pair' | 'saving' | 'sending' | 'done';
interface Decision { code: string; answer(yes: boolean): void }

function BrowserPair({ surface, busy, suspended, registerPairing }: AutofillPanelProps & { surface: Surface }) {
    const { model, mesh, open } = surface;
    const [step, move] = useState<Step>('pair');
    const [qr, show] = useState('');
    const [decision, decide] = useState<Decision>();
    const [status, report] = useState('');
    const [attempt, begin] = useState<AbortController>();
    const [remove, select] = useState<string>();
    const { host, unavailable } = useAutofillHost(surface);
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
            origin: betaOrigin, verify,
            async register(secret, networkId, ownerKey, clientKey, current) {
                await verify(networkId, ownerKey, clientKey);
                const link = await temporaryConnectLink(secret, networkId, ownerKey, clientKey, betaOrigin);
                const routes = await directoryRoutes(active, link);
                if (!current() || session.current || document.hidden) throw Error('Pairing expired');
                await active.register(link, routes, current);
                return () => {
                    if (session.current || mesh.signal.aborted) return;
                    const job = session.current = new AbortController();
                    begin(job);
                    busy?.(true);
                    void deliverDirectory(active, link, AbortSignal.any([mesh.signal, job.signal]), true);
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
        report('');
    }
    async function directoryRoutes(host: AutofillHost, link: AutofillLink) {
        const routes = new Map<string, string>();
        for (const key of host.providers) routes.set(key, (await providerLink(link, key)).secret);
        return routes;
    }
    async function sendDirectory(host: AutofillHost, link: AutofillLink, signal: AbortSignal, register: boolean) {
        const routes = await directoryRoutes(host, link);
        signal.throwIfAborted();
        if (register) {
            move('saving');
            await host.register(link, routes, () => !signal.aborted);
        } else await host.updateProviders(link.admission, routes);
        await deliverDirectory(host, link, signal, register);
    }
    async function deliverDirectory(host: AutofillHost, link: AutofillLink, signal: AbortSignal, register: boolean) {
        if (signal.aborted) return;
        move('sending');
        report(t('Sending device list…'));
        try {
            const saved = await open(model, signal);
            if (!saved.clients.some(c => c.admission === link.admission)) throw Error('Stale browser');
            await sendDirectDirectory(saved, saved.identity, link, host.providers, saved.signal);
            if (signal.aborted) return;
            report(register ? t('Browser connected. Choose its autofill permissions in Vaults.') : t('Device list sent.'));
        } catch {
            if (!signal.aborted) report(t('Browser paired. Select Refresh devices in the browser and Send device list here.'));
        }
        if (!signal.aborted) {
            move('done');
            busy?.(false);
        }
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
            await sendDirectory(host, link, signal, true);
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
    if (attempt) return <section class="kx-card mesh-browsers">
        <h3>{t('Connect browser')}</h3>
        <p>{t('Autofill requests only. No database, backup or network management access.')}</p>
        <bdi>{betaDemo}</bdi>
        {status && <p role="status">{status}</p>}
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
            {step === 'done' ? t('Done') : step === 'sending' ? t('Close') : t('Cancel pairing')}
        </button>}
    </section>;
    if (!host) return unavailable ?
        <p role="status">{t('Connect is waiting for the current Mesh member list. Keep KeeWebX open and try again.')}</p> : null;
    if (!host.clients.length && !status) return null;
    return <section class="kx-card mesh-browsers">
        <h3>{t('Connect browsers')}</h3>
        <small>{t('This device · {}', host.identity.publicKey.slice(-10))}</small>
        {!host.owner && <p>{t('Only the network owner can add a browser. Vault owners manage autofill separately.')}</p>}
        {host.clients.map(link => <div class="device-sync__actions" key={link.admission}>
            <bdi>{browser(link)}</bdi>
            {host.owner && (remove === link.admission ? <>
                <button type="button" class="pill" onClick={event => {
                    if (live(event)) void host.remove(link.admission).then(() => select(undefined))
                        .catch(() => report(t('Removal failed. Try again.')));
                }}>{t('Confirm removal')}</button>
                <button type="button" class="link" onClick={() => select(undefined)}>{t('Cancel')}</button>
            </> : <>
                <button type="button" class="link" onClick={e => {
                    if (!live(e) || session.current) return;
                    const job = session.current = new AbortController();
                    begin(job);
                    busy?.(true);
                    move('sending');
                    report(t('Sending device list…'));
                    void sendDirectory(host, link, AbortSignal.any([mesh.signal, job.signal]), false).catch(() => {
                        if (job.signal.aborted) return;
                        move('done');
                        busy?.(false);
                        report(t('Could not update devices. Try again.'));
                    });
                }}>{t('Send device list')}</button>
                <button type="button" class="link" onClick={() => select(link.admission)}>{t('Remove')}</button>
            </>)}
        </div>)}
        {status && <p role="status">{status}</p>}
    </section>;
}

export function AutofillPanel(props: Surface & AutofillPanelProps) {
    if (!props.file) return <BrowserPair surface={props} suspended={props.suspended}
        busy={props.busy} registerPairing={props.registerPairing} />;
    return <VaultPanel {...props} />;
}

function VaultPanel(props: Surface & AutofillPanelProps) {
    const { host } = useAutofillHost(props);
    return host && props.file ? <Permissions file={props.file} host={host} model={props.model} /> : null;
}
