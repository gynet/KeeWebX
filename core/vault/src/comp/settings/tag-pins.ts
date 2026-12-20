import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { storageKey } from './storage-namespace';

function digest(value: string): string {
    return bytesToHex(sha256(utf8ToBytes(value)));
}

/** A demo is recreated on each load. Real vaults are identified by their root UUID. */
export function tagPinScope(files: readonly { uuid: string; demo?: boolean }[]): string {
    if (!files.length || files.some(file => !file.demo && !file.uuid)) return '';
    const identities = files.map(file => file.demo ? 'demo' : 'vault:' + file.uuid);
    return JSON.stringify([...new Set(identities)].sort());
}

/** Only ordered, scope-specific IDs are persisted. Names are local to this view. */
export class TagPinStore {
    private readonly name: string;
    private pins = new Map<string, string | undefined>();
    private scanned = new Set<string>();

    constructor(scope: string) {
        this.name = scope ? storageKey('tag-pins:v1:' + digest(scope)) : '';
        if (!this.name) return;
        try {
            const ids: unknown = JSON.parse(localStorage.getItem(this.name) ?? '[]');
            if (!Array.isArray(ids)) return;
            for (const id of ids) {
                if (typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)) this.pins.set(id, undefined);
            }
        } catch {
            // A broken preference or unavailable browser storage must not block the vault.
        }
    }

    private id(key: string): string {
        return digest(JSON.stringify([this.name, key]));
    }

    resolve(tags: readonly { key: string }[]): string[] {
        if (!this.pins.size) return [];
        const available = new Set(tags.map(tag => tag.key));
        const pending = new Set<string>();
        for (const [id, key] of this.pins) if (key === undefined) pending.add(id);
        if (pending.size) {
            // An absent pin can reappear. Hash only new candidates as the index changes.
            for (const key of available) {
                if (!key || this.scanned.has(key)) continue;
                const id = this.id(key);
                if (pending.delete(id)) this.pins.set(id, key);
                if (!pending.size) break;
            }
            this.scanned = pending.size ? available : new Set();
        }
        return [...this.pins.values()].filter((key): key is string => key !== undefined && available.has(key));
    }

    save(keys: readonly string[]): boolean {
        const pins = new Map<string, string>();
        for (const key of new Set(keys)) {
            if (typeof key === 'string' && key) pins.set(this.id(key), key);
        }
        return this.write(pins);
    }

    rename(previous: string, next?: string): void {
        const from = this.id(previous.toLowerCase());
        if (!this.pins.has(from)) return;
        const key = next?.toLowerCase();
        const to = key && this.id(key);
        if (to === from) return;
        const pins = new Map<string, string | undefined>();
        for (const [id, label] of this.pins) {
            if (id !== from && id !== to) pins.set(id, label);
            else if (to) pins.set(to, key);
        }
        this.write(pins);
    }

    private write(pins: Map<string, string | undefined>): boolean {
        this.pins = pins;
        this.scanned.clear();
        if (!this.name) return false;
        try {
            const value = pins.size ? JSON.stringify([...pins.keys()]) : null;
            if (value === null) localStorage.removeItem(this.name);
            else localStorage.setItem(this.name, value);
            return localStorage.getItem(this.name) === value;
        } catch {
            return false;
        }
    }
}
