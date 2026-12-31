/** @jsxImportSource preact */
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { readCamera } from '@keewebx/p2p/camera';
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

interface Props {
    signal: AbortSignal;
    valid(text: string): boolean;
    onScan(text: string): void;
    onCancel(): void;
}

// Mounted by the owner's Scan action. Updating the session view must not reopen
// the camera. Keep only the feedback state here, never the scanned contents.
export function ScanConnect(props: Props) {
    const { signal } = props;
    const latest = useRef(props);
    latest.current = props;
    const video = useRef<HTMLVideoElement>(null);
    const cancel = useRef<() => void>(undefined);
    const [attempt, retry] = useState(0);
    const [issue, setIssue] = useState<'wrong' | 'timeout' | 'camera'>();
    const failed = issue === 'timeout' || issue === 'camera';

    useLayoutEffect(() => {
        const scan = new AbortController();
        const stop = () => scan.abort();
        const dismiss = () => {
            if (scan.signal.aborted) return;
            stop();
            latest.current.onCancel();
        };
        cancel.current = dismiss;
        if (signal.aborted || document.hidden) return dismiss();
        const options = { signal: scan.signal };
        signal.addEventListener('abort', dismiss, options);
        window.addEventListener('pagehide', dismiss, options);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) dismiss();
        }, options);
        const preview = video.current!;
        preview.parentElement?.scrollIntoView({ block: 'nearest' });
        void readCamera(preview, scan.signal, text => {
            if (scan.signal.aborted || signal.aborted || document.hidden) return false;
            try {
                if (latest.current.valid(text)) return true;
            } catch { /* Ignore malformed codes without displaying their contents. */ }
            setIssue('wrong');
            return false;
        }).then(text => {
            if (scan.signal.aborted || signal.aborted || document.hidden) return;
            stop();
            latest.current.onScan(text);
        }, error => {
            if (!scan.signal.aborted) setIssue(error instanceof Error && error.message === 'qr' ? 'timeout' : 'camera');
        });
        return stop;
    }, [signal, attempt]);

    return <div role="group" aria-label={t('Scan QR code')}>
        <video ref={video} muted playsInline disablePictureInPicture disableRemotePlayback
            style={{ display: failed ? 'none' : 'block', width: 'min(100%, 18rem, 42vh)', aspectRatio: '1',
                objectFit: 'cover', margin: '0 auto', borderRadius: '0.75rem', background: '#111' }} />
        <p role="status">{issue === 'camera' ? t('Camera unavailable. Allow camera access and try again.') :
            issue === 'timeout' ? t('Scan timed out. Try again.') :
            issue === 'wrong' ? t('This QR code is invalid or expired. Scan a new Connect code.') :
            t('Point the camera at the Connect QR code on the other device.')}</p>
        <button type="button" class="pill" onClick={() => cancel.current?.()}>{t('Cancel')}</button>
        {failed && <button type="button" class="pill" onClick={event => {
            if (!event.isTrusted || signal.aborted || document.hidden) return;
            setIssue(undefined);
            retry(count => count + 1);
        }}>{t('Try again')}</button>}
    </div>;
}
