import { useId, useState } from 'preact/hooks';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import type { runtime } from './runtime';
import type { Device } from './store';
import { deviceName } from './vault-status';

type Ownership = Pick<ReturnType<typeof runtime>['peerSessions']['ownership'], 'state' | 'accept' | 'cancel' | 'dismiss'>;

export function OfferOwnership({ name, send }: { name: string; send(): void }) {
    const [review, setReview] = useState(false);
    const hint = useId();
    if (!review) return <button type="button" class="link mesh-transfer" aria-label={t('Transfer ownership to {}', name)}
        onClick={() => setReview(true)}>
        <Icon name="exchange-alt" size={18} />{t('Transfer ownership')}
    </button>;
    return <div class="mesh-transfer-review" role="group" aria-label={t('Network ownership')}>
        <strong>{t('Transfer network ownership to {}?', name)}</strong>
        <p id={hint}>{t('This device becomes a regular member only after the other device accepts. Vault ownership stays the same.')}</p>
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
            {t('This device will manage network membership. Vault ownership stays the same.')}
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
