import { normalizeDeviceName } from '@keewebx/p2p/session';
import { storageKey } from 'comp/settings/storage-namespace';

const key = storageKey('deviceSync.localName.v1');

export function browserForm(): 'desktop' | 'mobile' | 'tablet' {
    const browser = globalThis.navigator;
    if (!browser) return 'desktop';
    const { userAgent, platform, maxTouchPoints } = browser;
    if (/iPad|Tablet/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1) ||
        (/Android/i.test(userAgent) && !/Mobile/i.test(userAgent))) return 'tablet';
    return /Android|iPhone|Mobile/i.test(userAgent) ? 'mobile' : 'desktop';
}

export function browserKind(): 'desktop' | 'mobile' {
    return browserForm() === 'desktop' ? 'desktop' : 'mobile';
}

// Only a name chosen in this browser is persisted. The editor can show a
// localized placeholder without turning the default into a permanent name.
export function storedName(): string {
    try {
        const value = localStorage.getItem(key);
        return value ? normalizeDeviceName(value) : '';
    } catch { return ''; }
}

function defaultName() {
    return browserKind() === 'mobile' ? 'Mobile browser' : 'Desktop browser';
}

// A coarse display hint for the signed profile only. Never copy the UA,
// browser version, or hardware identifiers into the directory.
export function clientName(): string {
    const name = storedName();
    if (name) return name;
    const agent = globalThis.navigator?.userAgent ?? '';
    if (/iPhone/i.test(agent)) return 'iPhone';
    if (/iPad/i.test(agent)) return 'iPad';
    if (/Firefox\//i.test(agent)) return 'Firefox';
    return defaultName();
}

export function selfName(fallback?: string): string {
    return storedName() || fallback || defaultName();
}

export function saveSelfName(value: string): string {
    const next = /^\p{Zs}*$/u.test(value) ? '' : normalizeDeviceName(value);
    const previous = localStorage.getItem(key);
    if (next && next !== previous) localStorage.setItem(key, next);
    else if (!next && previous !== null) localStorage.removeItem(key);
    return next || defaultName();
}
