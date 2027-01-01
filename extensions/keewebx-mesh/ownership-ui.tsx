import type { ComponentChildren } from 'preact';
import { useId, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import type { runtime } from './runtime';
import type { Device } from './store';
import { deviceName } from './member-presence';
import { clientName } from './device-name';
import { isStandalone } from 'comp/browser/standalone';

declare const __KW_CONNECT_MESH_BETA__: boolean;

type Ownership = Pick<ReturnType<typeof runtime>['peerSessions']['ownership'], 'state' | 'accept' | 'cancel' | 'dismiss'>;

export function OwnerChoice({ id }: { id: string }) {
    return <small id={id} class="mesh-owner-choice">
        <Icon name="info" size={18} />
        <span>{t('Creating a Mesh makes this device the owner. Choose a device you keep handy, like your phone, to approve new members.')}</span>
    </small>;
}

export function NetworkOwner({ owner, device, enabled }: { owner: boolean; device?: Device; enabled: boolean }) {
    return <div class="device-sync__role">
        <details class="device-sync__help">
            <summary>
                <span>
                    <small class="muted">{t('Network owner')}</small>
                    <strong>{owner ? t('This device') : device ? deviceName(device) : t('Unknown owner')}</strong>
                </span>
                <Icon name="chevron" />
            </summary>
            <p>{t('The owner approves new devices and can remove members. A phone you carry is a good choice.')}</p>
            <p>{t('Members can sync while the network owner is offline. Each vault keeps its own owner and sharing settings.')}</p>
            <p>{owner
                ? t('Before replacing this device or clearing site data, choose an online member in Mesh → Settings → Network management. Headless devices can’t own a Mesh.')
                : t('To make this device the owner, keep both devices online. On the current owner’s device, open Mesh → Settings → Network management and choose “Transfer ownership” next to this device.')}</p>
        </details>
        <div class="mesh-local-client">
            {!owner && <span>{t('This device')} · </span>}
            <bdi>{clientName()}</bdi>
            <span> · {isStandalone() ? t('KeeWebX PWA') : t('KeeWebX Web')}</span>
            <span class="mesh-client-role" data-owner={owner}>{owner ? t('Owner') : t('Member')}</span>
        </div>
        {!enabled && <small>{t('Enable device sync to invite another device.')}</small>}
    </div>;
}

type TransferControl = Pick<ReturnType<typeof runtime>['peerSessions']['ownership'], 'canOffer' | 'offer'>;

export function NetworkManagement({ owner, available, list, ownership, children }: {
    owner: boolean; available: boolean; list: readonly Device[]; ownership: TransferControl; children: ComponentChildren;
}) {
    const targets = owner && available ? list.filter(device => ownership.canOffer(device)) : [];
    return <section class="mesh-management" aria-label={t('Network management')}>
        <h3 class="mesh-section-title">{t('Network management')}</h3>
        {owner && <div class="kx-card mesh-transfer-list">
            <strong>{t('Transfer network ownership')}</strong>
            {!targets.length && <p class="muted">{t('Keep both devices online. Only eligible browser members can accept ownership.')}</p>}
            {targets.map(device => <div key={device.key} class="device-sync__actions">
                <bdi>{deviceName(device)}</bdi>
                <OfferOwnership name={deviceName(device)} send={() => ownership.offer(device)} />
            </div>)}
        </div>}
        {children}
    </section>;
}

function OfferOwnership({ name, send }: { name: string; send(): void }) {
    const [review, setReview] = useState(false);
    const hint = useId();
    if (!review) return <button type="button" class="link mesh-transfer" aria-label={t('Transfer ownership to {}', name)}
        onClick={() => setReview(true)}>
        <Icon name="exchange-alt" size={18} />{t('Transfer ownership')}
    </button>;
    return <div class="mesh-transfer-review" role="group" aria-label={t('Network ownership')}>
        <strong>{t('Transfer network ownership to {}?', name)}</strong>
        <p id={hint}>{t('Once {} accepts, you’ll review join requests there. This device becomes a regular member. Vault ownership stays the same.', name)}</p>
        {typeof __KW_CONNECT_MESH_BETA__ !== 'undefined' && __KW_CONNECT_MESH_BETA__ &&
            <small>{t('Connect browsers will need to pair again with the new owner and receive new autofill permissions.')}</small>}
        <div class="device-sync__actions">
            <button type="button" class="pill pill--tinted" aria-describedby={hint}
                onClick={() => { setReview(false); send(); }}>{t('Send offer')}</button>
            <button type="button" class="link" onClick={() => setReview(false)}>{t('Cancel')}</button>
        </div>
    </div>;
}

function message(kind: NonNullable<Ownership['state']>['kind'], name: string) {
    switch (kind) {
        case 'incoming': return t('{} wants this device to become the network owner.', name);
        case 'offering': return t('Waiting for {} to accept ownership.', name);
        case 'accepted': return t('Offer accepted. Waiting for confirmation. The transfer can no longer be canceled.');
        case 'declined': return t('Ownership transfer declined.');
        case 'expired': return t('The ownership offer expired.');
        case 'failed': return t('Could not transfer network ownership. Check both devices and try again.');
        case 'complete': return t('Network ownership transferred.');
    }
}

export function OwnershipNotice({ ownership, list, pending }: {
    ownership: Ownership; list: readonly Device[]; pending?: string;
}) {
    const state = pending ? { kind: 'accepted' as const, peerKey: pending } : ownership.state;
    if (!state) return null;
    const { kind, peerKey } = state;
    const name = deviceName(list.find(device => device.key === peerKey) ?? { key: peerKey, name: '' });
    return <section class="kx-card mesh-ownership" aria-label={t('Network ownership')} data-state={kind}>
        <h3><Icon name={kind === 'complete' ? 'check' : 'exchange-alt'} size={20} />{t('Network ownership')}</h3>
        <p role={kind === 'incoming' || kind === 'failed' ? 'alert' : 'status'}>{message(kind, name)}</p>
        {kind === 'incoming' && <small class="muted">
            {t('You’ll need to open KeeWebX on this device to approve new members. Vault ownership stays the same.')}
        </small>}
        {kind !== 'accepted' && <div class="device-sync__actions">
            {kind === 'incoming' ? <>
                <button type="button" class="pill pill--tinted" onClick={() => ownership.accept()}>{t('Accept ownership')}</button>
                <button type="button" class="link" onClick={() => ownership.cancel()}>{t('Decline')}</button>
            </> : kind === 'offering' ?
                <button type="button" class="link" onClick={() => ownership.cancel()}>{t('Cancel transfer')}</button> :
                <button type="button" class="link" onClick={() => ownership.dismiss()}>{t('Dismiss')}</button>}
        </div>}
    </section>;
}
