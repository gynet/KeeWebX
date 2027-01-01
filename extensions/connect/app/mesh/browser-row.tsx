import { useId, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { AutofillHost, AutofillLink, AutofillPanelProps } from 'app/extension-host/sync-contribution';
import { t } from 'app/i18n';
import { IconTile } from 'ui-kit/components';
import { Icon } from 'ui-kit/mark';
import { betaDemo, betaOrigin, browserScope } from './beta';
import { NotificationSettings, useClientHint } from './notification-settings';
import { browser, Permissions, VaultSummary } from './vault-permissions';

interface Props {
    model: AppModel;
    host: AutofillHost;
    link: AutofillLink;
    vaults: AutofillPanelProps['vaults'];
    open: boolean;
    toggle(): void;
    remove?(event: Event): void;
}

function RemoveBrowser({ remove }: { remove(event: Event): void }) {
    const [confirm, select] = useState(false);
    return confirm ? <>
        <button type="button" class="pill" onClick={remove}>{t('Confirm removal')}</button>
        <button type="button" class="link" onClick={() => select(false)}>{t('Cancel')}</button>
    </> : <button type="button" class="link" onClick={() => select(true)}>{t('Remove')}</button>;
}

// A restricted client has a separate admission and no sync or backup actions.
// Keep the key suffix and site scope visible even when a signed hint is available.
export function BrowserRow({ model, host, link, vaults, open, toggle, remove }: Props) {
    const id = useId();
    const hint = useClientHint(link);
    const client = hint?.clientType === 'userscript' ? t('Connect Userscript') :
        hint?.clientType === 'extension' ? t('Connect Extension') : undefined;
    const status = hint?.online ? t('Online') : hint ? t('Not connected') : t('Paired');
    const capabilities = hint?.capabilities;
    const send = capabilities?.includes('push.send.v1');
    const receive = capabilities?.includes('push.receive.v1');
    const push = !capabilities ? t('Not reported') : send && receive ? t('Send and receive') :
        send ? t('Send') : receive ? t('Receive') : t('None reported');
    return <div class="device-sync__actions">
        <div class="device-sync__member">
            <IconTile name="key" size={20} />
            <span class="device-sync__member-name">
                <span class="mesh-client-heading" id={id}>
                    <strong><bdi>{hint?.name || browser(link)}</bdi></strong>
                    {client && <span> · {client}</span>}
                    <span class="mesh-client-role">{t('Connect')}</span>
                </span>
                <span class="mesh-member-meta" id={id + '-scope'}>
                    <span>{t('Autofill only')}</span>
                    {hint?.name && <bdi class="mesh-client-id">{browser(link)}</bdi>}
                </span>
            </span>
            <small data-presence={hint?.online ? 'online' : hint ? 'disconnected' : undefined}>{status}</small>
            <button type="button" class="link mesh-more" aria-label={t('Manage autofill access')}
                title={t('Manage autofill access')} aria-expanded={open} aria-describedby={id + ' ' + id + '-scope'}
                aria-controls={id + '-details'} onClick={toggle}>
                <Icon name={open ? 'times' : 'gear'} size={20} />
            </button>
        </div>
        {(!hint || open) && <VaultSummary model={model} host={host} client={link} vaults={vaults} />}
        <div class="mesh-client-details" id={id + '-details'} hidden={!open}>
            {open && <>
                <div class="mesh-member-meta">
                    <span>{t('Connection · {}', hint?.online ? 'WebRTC' : hint ? status : t('Unknown'))}</span>
                    <span>{hint?.version ? 'v' + hint.version : t('Version unknown')}</span>
                    <span>{t('Push support · {}', push)}</span>
                </div>
                {!hint && <small>{t('This browser is paired. Its client type, version and live status are unavailable.')}</small>}
                <Permissions model={model} host={host} client={link} vaults={vaults} />
                {link.origin === betaOrigin ?
                    <small class="connect-test-url">{t('For this Beta, set each test entry’s URL to this exact address, including the path.')}
                        <span dir="ltr">{betaDemo}</span>
                    </small> : link.origin === browserScope ?
                        <small>{t('Only matching accounts for the current HTTPS site are shown. Each fill requires approval.')}</small> :
                        <small>{t('Only logins with this exact HTTPS origin can be requested.')} <bdi>{link.origin}</bdi></small>}
                <small>{t('This device · {}', host.identity.publicKey.slice(-10))}</small>
                {link.origin === browserScope && <NotificationSettings host={host} link={link} />}
                {remove && <div class="device-sync__actions"><RemoveBrowser remove={remove} /></div>}
            </>}
        </div>
    </div>;
}
