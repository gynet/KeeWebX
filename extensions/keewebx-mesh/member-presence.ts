import type { AppModel } from 'models/app-model';
import { t } from 'app/i18n';
import { presence, type DisplayPresence, type Presence } from './member-state';
import { runtime } from './runtime';

export function deviceName(device: { name: string; key: string }) {
    return device.name || t('Device {}', device.key.slice(-6));
}

export function sessionPresence(model: AppModel, key: string): Presence {
    const sync = runtime(model);
    return presence(sync.config.enabled, navigator.onLine === false, sync.peerSessions.status(key, true));
}

// A missed manual probe changes only the displayed presence. The live
// channel retains its own lifetime and its versioned receipts.
export function nodePresence(model: AppModel, key: string): DisplayPresence {
    const status = sessionPresence(model, key);
    if (status === 'paused' || status === 'offline') return status;
    return runtime(model).peerSessions.unconfirmed(key) ? 'unconfirmed' : status;
}

export function statusLabel(status: DisplayPresence) {
    switch (status) {
        case 'unconfirmed': return t('No reply yet');
        case 'online': return t('Online');
        case 'discovering': return t('Discovering…');
        case 'connecting': return t('Connecting…');
        case 'failed': return t('Connection failed');
        case 'offline': return t('This browser is offline');
        case 'paused': return t('Sync paused');
        case 'disconnected': return t('Not connected');
    }
}
