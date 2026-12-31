/** @jsxImportSource preact */
import { useMemo } from 'preact/hooks';
import { invitationImage } from '@keewebx/p2p/qr-encode';
import { t } from 'app/i18n';

export function BrowserInvitation({ text }: { text: string }) {
    const src = useMemo(() => {
        try { return invitationImage(text); }
        catch { return ''; } // The invitation text remains available for manual entry.
    }, [text]);
    return src ? <img src={src} alt={t('Invitation')} draggable={false}
        style={{ display: 'block', width: '100%', maxWidth: '18rem', height: 'auto', margin: '0 auto' }} /> : null;
}
