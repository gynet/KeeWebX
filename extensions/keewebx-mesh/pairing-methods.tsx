import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';

interface Props {
    show(event: MouseEvent): void;
    scan(event: MouseEvent): void;
    scanLabel?: string;
}

// The primary button is a convenience only. No camera starts and no
// invitation is issued until the user explicitly chooses a direction.
export function PairingMethods({ show, scan, scanLabel }: Props) {
    const scanFirst = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
    const display = <button key="show" type="button" class={scanFirst ? 'pill' : 'pill pill--primary'}
        onClick={show}>
        <Icon name="qrcode" size={24} />
        <strong>{t('Show QR code')}</strong>
    </button>;
    const camera = <button key="scan" type="button" class={scanFirst ? 'pill pill--primary' : 'pill'}
        onClick={scan}>
        <Icon name="camera" size={24} />
        <strong>{scanLabel ?? t('Scan QR code')}</strong>
    </button>;
    return <div class="device-sync__choices">
        {scanFirst ? [camera, display] : [display, camera]}
    </div>;
}
