import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { InlineHelp } from 'ui-kit/inline-help';
import type { AppModel } from 'models/app-model';
import type { AutofillHost, AutofillLink, AutofillPanelProps } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';

import { betaOrigin, browserScope } from './beta';

export const browser = (link: AutofillLink) => t('Connect browser · {}', link.clientKey.slice(-10)) +
    (link.origin === betaOrigin ? '' : ' · ' + (link.origin === browserScope ? t('HTTPS sites') : link.origin));
type Vault = NonNullable<AutofillPanelProps['file']>;
interface AccessProps {
    model: AppModel;
    host: AutofillHost;
}
interface Pair extends AccessProps {
    file: Vault;
    client: AutofillLink;
    owned: boolean;
}

type Permission = 'fill' | 'connect.lookup.v1' | 'none' | 'available' | 'unavailable' | 'unknown';
// Reading a shared copy must never establish a new copy binding. A failed check
// or an unavailable copy says nothing about permissions on another device.
async function inspect({ host, file, client, owned }: Pair): Promise<Permission> {
    if (owned) return await host.permission(file, client.admission) ?? 'none';
    return await host.allows(file, client.admission, 'inspect') ? 'available' : 'unavailable';
}

function usePermission(pair: Pair) {
    const { host, file, client, owned } = pair;
    const [permission, setPermission] = useState<Permission>();
    useEffect(() => {
        let active = true;
        setPermission(undefined);
        void inspect(pair).catch(() => 'unknown' as const).then(value => {
            if (active && !host.signal.aborted) setPermission(value);
        });
        return () => { active = false; };
    }, [host, file, file.editSeq, file.dirty, client.admission, owned]);
    return permission;
}

function status(value?: Permission) {
    switch (value) {
        case 'connect.lookup.v1': return t('Authorized');
        case 'fill': return t('Fill only');
        case 'none': return t('Not authorized');
        case 'available': return t('Available here');
        case 'unavailable': return t('Unavailable here');
        case 'unknown': return t('Could not check access');
        default: return t('Checking…');
    }
}

function VaultStatus(pair: Pair) {
    const permission = usePermission(pair);
    return <span>
        <bdi>{vaultDisplayName(pair.model, pair.file)}</bdi>{' · '}{status(permission)}
    </span>;
}

// A failed read is not evidence of zero grants. A received copy can only
// report local availability, never the owner's full access list.
function BrowserSummary({ host, file, owned, model }: Omit<Pair, 'client'>) {
    const [label, setLabel] = useState<string>();
    useEffect(() => {
        let active = true;
        setLabel(undefined);
        void Promise.all(host.clients.map(client => inspect({ host, file, client, owned, model })))
            .then(values => {
                const count = values.filter(value => value === 'fill' || value === 'connect.lookup.v1' || value === 'available').length;
                return values.length === 1 ? status(values[0]) :
                    t('{} of {} browsers', String(count), String(values.length));
            }).catch(() => t('Could not check access')).then(value => {
                if (active && !host.signal.aborted) setLabel(value);
            });
        return () => { active = false; };
    }, [host, file, file.editSeq, file.dirty, owned, model]);
    return <small class="muted" role="status">
        {owned ? t('Autofill') : t('Autofill on this device')} · {label ?? t('Checking…')}
    </small>;
}

const unlock = () => t('Unlock a vault saved in this browser to check access. The built-in demo vault cannot provide logins.');

export function VaultSummary({ model, host, client, vaults = [] }: AccessProps & Pick<AutofillPanelProps, 'vaults'> & {
    client: AutofillLink;
}) {
    return <small class="connect-vault-summary" role="status">
        {!vaults.length ? unlock() : <>
            <strong>{t('Open vaults on this device')}</strong>
            {vaults.map(({ file, owned }) => <VaultStatus key={file.id} {...{ model, host, client, file, owned }} />)}
        </>}
    </small>;
}

function Grant(props: Pair & {
    byVault: boolean; busy: boolean;
    change(file: Vault, client: AutofillLink, allow: boolean): void;
}) {
    const { host, model, client, file, owned, byVault, busy, change } = props;
    const permission = usePermission(props);
    const name = vaultDisplayName(model, file);
    if (!owned) return <p>
        {!byVault && <strong>{browser(client)} </strong>}
        {t('Only the original owner of {} can grant access.', name)}{' '}
        <span role="status">{status(permission)}</span>
    </p>;
    const allowed = permission === 'fill' || permission === 'connect.lookup.v1';
    const disabled = busy || (permission !== 'none' && !allowed);
    function update(event: Event, allow: boolean) {
        if (event.isTrusted && !document.hidden && document.hasFocus() && !host.signal.aborted && !disabled) {
            change(file, client, allow);
        }
    }
    return <>
        <label class="cardlist__row">
            <span>{byVault ? name : browser(client)}
                {permission === 'fill' && <small>{t('Fill only. Account suggestions are off.')}</small>}
                {permission === 'unknown' && <small role="alert">{t('Could not check access. Reopen the saved vault.')}</small>}
            </span>
            <input type="checkbox" aria-label={t('Allow {} to request autofill from {}', browser(client), name)}
                checked={allowed} disabled={disabled} onChange={event => {
                    const allow = event.currentTarget.checked;
                    event.currentTarget.checked = allowed;
                    update(event, allow);
                }} />
        </label>
        {permission === 'fill' && <button type="button" class="pill pill--tinted" disabled={busy}
            aria-label={t('Allow account suggestions for {} from {}', browser(client), name)}
            onClick={event => update(event, true)}>{t('Allow account suggestions')}</button>}
    </>;
}

// One permission, editable from either end of the browser ↔ vault relationship.
export function Permissions({ model, host, file, client, readOnly, compact, vaults = [] }: AccessProps & AutofillPanelProps & {
    client?: AutofillLink;
}) {
    const [error, fail] = useState(false);
    const [busy, setBusy] = useState(false);
    const hint = useId();
    const panel = useRef<HTMLFieldSetElement>(null);
    useLayoutEffect(() => {
        if (client && panel.current?.getClientRects().length) panel.current.scrollIntoView({ block: 'nearest' });
    }, [client?.admission]);
    if (!host.clients.length) return null;
    function change(file: Vault, client: AutofillLink, allow: boolean) {
        setBusy(true);
        fail(false);
        void host.grant(file, client.admission, allow, 'connect.lookup.v1')
            .catch(() => fail(true)).finally(() => setBusy(false));
    }
    if (file && compact) {
        if (error) return <small role="alert">{t('Could not change access. Save the database and try again.')}</small>;
        if (busy) return <small role="status">{t('Saving…')}</small>;
        return <BrowserSummary model={model} host={host} file={file} owned={!readOnly} />;
    }
    const common = { model, host, change, busy };
    const title = readOnly ? t('Autofill access') : t('Allow Autofill');
    const description = t('Before approval, this browser can see matching usernames, entry titles and vault names for the current site within its pairing scope.') +
        ' ' + t('Each fill requires approval. Browsers cannot sync or back up this database.');
    return <fieldset ref={panel} class="autofill-permissions" aria-label={title}
        aria-describedby={readOnly ? undefined : hint}>
        <legend>{file && !readOnly ?
            <InlineHelp id={hint} label={t('About autofill for {}', vaultDisplayName(model, file))}
                description={description}>{title}</InlineHelp> : title}</legend>
        {!file && !readOnly && <small id={hint}>{description}</small>}
        {file && host.clients.map(link => <Grant key={link.admission} {...common} file={file}
            owned={!readOnly} client={link} byVault={false} />)}
        {client && !vaults.length && <p>{unlock()}</p>}
        {client && vaults.map(({ file, owned }) =>
            <Grant key={file.id} {...common} file={file} owned={owned} client={client} byVault />)}
        {error && <small role="alert">{t('Could not change access. Save the database and try again.')}</small>}
    </fieldset>;
}
