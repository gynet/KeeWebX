import { useId } from 'preact/hooks';
import { t } from 'app/i18n';
import { InlineHelp } from 'ui-kit/inline-help';

export function EncryptionHelp() {
    return <InlineHelp id={useId()} label={t('About the two layers of encryption')}
        description={t('Your KDBX file is already encrypted. The WebRTC standard requires DTLS encryption for the data channel between your devices, even when you use a relay.')}>
        <strong>{t('TURN relays encrypted traffic.')}</strong>
    </InlineHelp>;
}
