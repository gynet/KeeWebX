import { useLayoutEffect, useState } from 'preact/hooks';
import { invitationImage } from '@keewebx/p2p/qr';
import { t } from 'app/i18n';

// Encoding a QR image can occupy the UI thread for hundreds of milliseconds
// on mobile. Keep Cancel and navigation available even on a cold worker start.
function renderInvitation(text: string, receive: (src: string) => void) {
    let worker: Worker | undefined;
    let timer: number;
    let done = false;
    function stop() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker?.terminate();
        worker = undefined;
    }
    function fallback() {
        if (done) return;
        stop();
        let image = '';
        try { image = invitationImage(text); } catch { /* File download remains available. */ }
        receive(image);
    }
    try {
        if (location.protocol === 'file:' || typeof Worker === 'undefined') {
            timer = window.setTimeout(fallback, 0);
        } else {
            worker = new Worker(new URL(/* webpackChunkName: "mesh-qr" */ './invitation-worker.ts', import.meta.url));
            worker.onmessage = ({ data }: MessageEvent<string>) => {
                if (done) return;
                stop();
                receive(data);
            };
            worker.onmessageerror = fallback;
            worker.onerror = event => {
                event.preventDefault();
                fallback();
            };
            timer = window.setTimeout(fallback, 5000);
            worker.postMessage(text);
        }
    } catch {
        fallback();
    }
    return stop;
}

export function InvitationImage({ text, alt }: { text: string; alt: string }) {
    const [result, setResult] = useState<{ text: string; src: string }>();
    useLayoutEffect(() => renderInvitation(text, src => setResult({ text, src })), [text]);
    if (result?.text !== text) return <small role="status" class="mesh-qr-pending">{t('Loading…')}</small>;
    if (!result.src) return <small role="alert">{t('Could not display the QR code. Use the invitation file.')}</small>;
    return <img src={result.src} alt={alt} />;
}
