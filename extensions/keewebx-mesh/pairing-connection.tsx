import { useLayoutEffect, useState } from 'preact/hooks';
import { pairingDirectMs } from '@keewebx/p2p/pairing';
import { pairingMode, type Network } from '@keewebx/p2p/transport';
import { t } from 'app/i18n';

export type PairingPhase = 'discovery' | 'direct' | 'relay' | 'retry' | 'verifying';

interface Props {
    network: Network;
    phase?: PairingPhase;
    onSettings(): void;
}

function progressMessage(phase: PairingPhase, slow: boolean, custom: boolean) {
    switch (phase) {
        case 'discovery': return '';
        case 'relay': return t('Trying KeeWebX Relay…');
        case 'retry': return t('Retrying the connection… Keep both pages visible.');
        case 'verifying': return t('Preparing the comparison code…');
        case 'direct':
            if (slow) return t('Still trying a direct connection…');
            return t(custom ? 'Device found. Connecting…' : 'Device found. Connecting directly…');
    }
}

// The invitation carries no remote policy. Show the same local policy used by
// diagnostics, and keep a slow direct connection alive while offering help.
export function PairingConnection({ network, phase, onSettings }: Props) {
    const mode = pairingMode(network);
    const relayOnly = mode === 'fallback' && network.relayOnly;
    const [slow, setSlow] = useState(false);
    useLayoutEffect(() => {
        setSlow(false);
        if (phase !== 'direct' || mode !== 'direct') return;
        const timer = setTimeout(() => setSlow(true), pairingDirectMs);
        return () => clearTimeout(timer);
    }, [phase, mode]);
    const label = mode === 'custom' ? t('Custom TURN') : relayOnly ? t('Relay only') :
        mode === 'fallback' ? t('Direct first · KeeWebX Relay (TURN) allowed') : t('Direct only · TURN off');
    const help = mode === 'custom' ? t('Use the same TURN type and URL on both devices.') :
        mode === 'fallback' ? t('Allow KeeWebX Relay on the other device too.') :
            t('For relay fallback, enable TURN on both devices.');
    const progress = phase && progressMessage(relayOnly && phase === 'direct' ? 'relay' : phase, slow, mode === 'custom');
    const showHelp = phase === 'discovery' || phase === 'retry' || phase === 'relay' || (phase === 'direct' && slow);
    return <div class="device-sync__pair-mode">
        <strong>{label}</strong>
        {!phase && <button type="button" class="link" onClick={onSettings}>{t('Connection settings')}</button>}
        {phase && <small role={progress ? 'status' : undefined}>
            {progress && <>{progress} </>}
            {showHelp && help}
        </small>}
    </div>;
}
