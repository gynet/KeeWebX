import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { t } from 'app/i18n';
import { connectionLog } from './connection-log';

declare function require(module: '@keewebx/p2p/browser'): typeof import('@keewebx/p2p/browser');

export function useConnectionStatus() {
    const { rtcDiagnostics } = require('@keewebx/p2p/browser');
    const [status, setStatus] = useState(rtcDiagnostics.snapshot);
    useEffect(() => {
        const refresh = () => setStatus(rtcDiagnostics.snapshot());
        const stop = rtcDiagnostics.subscribe(refresh);
        refresh();
        return stop;
    }, [rtcDiagnostics]);

    const path = {
        idle: t('No active connection'), direct: t('Connected directly'), unknown: t('Checking the connection path. Transfer paused.'),
        mixed: t('Direct and TURN connections'),
        relay: status.relayAllowed ? t('Using TURN') : t('Relay blocked')
    };
    const label = path[status.route];
    // A verified relay can stay active while a second peer is still negotiating.
    return { status, path: status.hasUnverifiedPath && status.route !== 'unknown'
        ? t('{} · Transfers on unverified paths are paused.', label) : label };
}

function ConnectionLog() {
    const [latest, setLatest] = useState('');
    // Hold the exact text being reviewed or copied. A new event must never
    // move a selection or change a manual copy while the user is reading it.
    const [preview, setPreview] = useState('');
    const [copyState, setCopyState] = useState<'copying' | 'copied' | 'manual'>();
    const field = useRef<HTMLTextAreaElement>(null);
    const request = useRef(0);
    const refresh = useCallback(() => {
        const text = connectionLog.summary();
        setLatest(text);
        if (!text) {
            request.current++;
            setPreview('');
            setCopyState(undefined);
        }
        return text;
    }, []);
    useLayoutEffect(() => {
        const stop = connectionLog.subscribe(refresh);
        refresh();
        return () => { request.current++; stop(); };
    }, [refresh]);
    useLayoutEffect(() => {
        if (copyState !== 'manual') return;
        field.current?.focus();
        field.current?.select();
    }, [copyState]);

    async function copy() {
        const text = preview || refresh();
        if (!text || copyState === 'copying') return;
        const current = ++request.current;
        setCopyState('copying');
        try {
            await navigator.clipboard.writeText(text);
            if (current === request.current) setCopyState('copied');
        } catch {
            if (current !== request.current) return;
            setPreview(text);
            setCopyState('manual');
        }
    }

    function show(text: string) {
        setPreview(text);
        setCopyState(undefined);
    }
    return <div class="device-sync__connection-log">
        <h3>{t('Connection log')}</h3>
        <small class="muted">{t('Recent events in this tab (UTC). No vault or device names. Nothing is uploaded automatically.')}</small>
        {!latest ? <small role="status">{t('No connection events yet.')}</small> : <>
            <div class="device-sync__actions">
                <button type="button" class="pill pill--tinted" disabled={copyState === 'copying'}
                    onClick={() => void copy()}>{t('Copy log')}</button>
                <button type="button" class="link" aria-expanded={!!preview} disabled={copyState === 'copying'}
                    onClick={() => show(preview ? '' : refresh())}>{preview ? t('Hide log') : t('View log')}</button>
                <button type="button" class="link" onClick={() => connectionLog.clear()}>{t('Clear log')}</button>
            </div>
            {copyState === 'copied' && <small role="status">{t('Diagnostics copied')}</small>}
            {copyState === 'manual' && <small role="status">{t('Could not copy. Select the diagnostics text and copy it manually.')}</small>}
            {preview && <textarea ref={field} rows={6} readOnly spellcheck={false} aria-label={t('Connection log')} value={preview} />}
            {preview && preview !== latest && <button type="button" class="link" disabled={copyState === 'copying'}
                onClick={() => show(refresh())}>{t('Refresh logs')}</button>}
        </>}
    </div>;
}

type DiagnosticProps = { turnAllowed: boolean; relays: readonly string[] };

function RelayDetails({ relays }: Pick<DiagnosticProps, 'relays'>) {
    const { discoveryRelayHealth } = require('@keewebx/p2p/browser');
    const [, refresh] = useState(0);
    useEffect(() => {
        // Read the existing sockets only while the diagnostics are visible.
        // No new discovery requests or relay addresses in exported logs.
        const timer = setInterval(() => refresh(value => value + 1), 2000);
        return () => clearInterval(timer);
    }, []);
    const labels = {
        idle: t('Idle'), connecting: t('Connecting…'), connected: t('Connected'), closed: t('Not connected'),
        silent: t('No response'), rejected: t('Rejected'), rate_limited: t('Rate limited')
    };
    return <>
        {relays.map((url, index) => {
            const state = discoveryRelayHealth(url);
            return <><dt>{t('Discovery relay {}', String(index + 1))}</dt><dd data-relay-state={state}>{labels[state]}</dd></>;
        })}
    </>;
}

function ConnectionDetails({ turnAllowed, relays }: DiagnosticProps) {
    const { status, path } = useConnectionStatus();
    const discovery = {
        idle: t('Idle'), connecting: t('Connecting…'), online: t('Connected'), offline: t('Unreachable')
    };
    const failures = {
        discovery: t('Discovery failed. Check the relay addresses on both devices.'),
        ice: turnAllowed ? t('No connection found. Check STUN and the TURN settings on both devices.') :
            t('No direct path found. Check STUN or try the same Wi-Fi network.'),
        relay: turnAllowed ? t('Vault transfer stopped because the selected relay was not authorized.') :
            t('A relay was selected. Vault transfer stopped because only direct connections are allowed.'),
        unverified: t('Vault transfer paused because the browser could not verify the connection path.'),
        interrupted: t('The peer disconnected. Keep both pages visible to reconnect.')
    };
    return <>
        <dl class="device-sync__diagnostics">
            <dt>WebRTC</dt><dd>{status.webrtc ? t('Available') : t('Unavailable')}</dd>
            <dt>{t('Discovery service')}</dt><dd>{discovery[status.discovery]}</dd>
            <dt>{t('Connection path')}</dt><dd>{path}</dd>
            {status.route !== 'idle' && <>
                <dt>{t('Local ICE candidate')}</dt><dd>{status.local === 'unknown' ? t('Unknown') : status.local}</dd>
                <dt>{t('Remote ICE candidate')}</dt><dd>{status.remote === 'unknown' ? t('Unknown') : status.remote}</dd>
            </>}
            <RelayDetails relays={relays} />
        </dl>
        {status.discovery === 'online' && <small class="muted">
            {t('For device status, check Connection path and the Devices tab.')}
        </small>}
        {status.failure && <small role="status">{failures[status.failure]}</small>}
        <ConnectionLog />
    </>;
}

export function NetworkDiagnostics(props: DiagnosticProps) {
    const [open, setOpen] = useState(false);
    return <details class="device-sync__network-report" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary><Icon name="server" size={20} />{t('Network diagnostics')}<Icon name="chevron" /></summary>
        {open && <ConnectionDetails {...props} />}
    </details>;
}
