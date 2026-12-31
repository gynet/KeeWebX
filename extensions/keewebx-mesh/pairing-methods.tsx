import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';

interface Props {
    show(event: MouseEvent): void;
    scan(event: MouseEvent): void;
    showTitle?: string;
    scanTitle?: string;
    showLabel?: string;
    scanLabel?: string;
    disabled?: boolean;
    mode?: 'show' | 'scan';
}

// The primary button is a convenience only. No camera starts and no
// invitation is issued until the user explicitly chooses a direction.
export function PairingMethods({ show, scan, showTitle, scanTitle, showLabel, scanLabel, disabled, mode }: Props) {
    const primary = mode ?? (navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches ? 'scan' : 'show');
    const display = <button key="show" type="button" class={primary === 'show' ? 'pill pill--primary' : 'pill'}
        disabled={disabled} onClick={show}>
        <Icon name="qrcode" size={24} />
        {showTitle ? <><strong>{showTitle}</strong><small>{showLabel ?? t('Show QR code')}</small></> :
            <strong>{showLabel ?? t('Show QR code')}</strong>}
    </button>;
    const camera = <button key="scan" type="button" class={primary === 'scan' ? 'pill pill--primary' : 'pill'}
        disabled={disabled} onClick={scan}>
        <Icon name="camera" size={24} />
        {scanTitle ? <><strong>{scanTitle}</strong><small>{scanLabel ?? t('Scan QR code')}</small></> :
            <strong>{scanLabel ?? t('Scan QR code')}</strong>}
    </button>;
    return <div class="device-sync__choices">
        {primary === 'scan' ? [camera, display] : [display, camera]}
    </div>;
}
