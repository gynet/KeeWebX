import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encode, isDigest } from '@keewebx/crypto';
import { storageKey } from 'comp/settings/storage-namespace';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { vaultRoot } from 'app/vault-sync-host';

const key = storageKey('deviceSync.management.v1');

// This is a UI boundary inside one browser profile. Transfer permissions are
// checked separately against the decrypted root, pairing and live session.
type Profile = { vaults: Map<string, string | null>; raw: string | null };
type Unavailable = { initial: Profile['vaults']; invalid?: string };
const profiles = new WeakMap<AppModel, Profile | Unavailable>();

export function managementUnavailable(model: AppModel): boolean {
    const cached = profiles.get(model);
    return !!cached && 'initial' in cached;
}

function load(pending: Unavailable): Profile | undefined {
    try {
        const raw = localStorage.getItem(key);
        // Earlier versions have only local file IDs. Bind each previously
        // remembered slot to its root on the first successful unlock.
        if (raw === null) return { vaults: pending.initial, raw };
        // A malformed value can be repaired, but need not be parsed on every tick.
        if (pending.invalid === raw) return;
        pending.invalid = raw;
        const pairs: unknown = JSON.parse(raw);
        if (!Array.isArray(pairs)) return;
        const vaults = new Map<string, string | null>();
        for (const item of pairs) {
            if (!Array.isArray(item) || item.length !== 2) return;
            const [id, root] = item;
            if (typeof id !== 'string' || !id || vaults.has(id) || (root !== null && !isDigest(root))) return;
            vaults.set(id, root);
        }
        return { vaults, raw };
    } catch { /* No access to an unreadable profile. */ }
}

function profile(model: AppModel): Profile | undefined {
    const cached = profiles.get(model);
    if (cached && 'vaults' in cached) return cached;
    // Retry unavailable storage without treating imports made during the
    // outage as vaults that were already known on first use.
    const pending = cached ?? { initial: new Map(model.fileInfos.map(info => [info.id, null])) };
    const stored = load(pending);
    // If we eventually find a legacy profile, an already unlocked slot
    // must still belong to its original root, even after a same-ID import.
    if (!cached && !stored) bindOpenVaults(model, pending.initial);
    profiles.set(model, stored ?? pending);
    return stored;
}

// Same-name imports can reuse a local ID. Scope the digest to the local
// slot so it cannot identify the same database across browser profiles.
function tag(file: FileModel) {
    return bytesToHex(sha256(encode('management', file.id, vaultRoot(file))));
}

function bindOpenVaults(model: AppModel, vaults: Profile['vaults']) {
    for (const file of model.files) {
        if (file.active && !file.demo && model.fileInfos.get(file.id)) vaults.set(file.id, tag(file));
    }
}

export function hasManagementAccess(model: AppModel) {
    const stored = profile(model);
    if (!stored) return false;
    if (!model.fileInfos.length) return true;
    const remembered = model.fileInfos.some(info => stored.vaults.has(info.id));
    return model.files.some(file => {
        if (!file.active || file.demo || !model.fileInfos.get(file.id)) return false;
        const expected = stored.vaults.get(file.id);
        return !remembered || expected === null || (expected !== undefined && expected === tag(file));
    });
}

// Capture the profile before the first import. An unrelated vault opened
// while the originals are locked must not authorize itself across a reload.
export function rememberManagementVaults(model: AppModel, enabled: boolean) {
    const stored = profile(model);
    if (!enabled || !stored) return;
    const vaults = new Map([...stored.vaults].filter(([id]) => model.fileInfos.get(id)));
    if (hasManagementAccess(model)) bindOpenVaults(model, vaults);
    if (!vaults.size && stored.raw === null) return;
    const raw = JSON.stringify([...vaults]);
    if (raw === stored.raw) return;
    try {
        localStorage.setItem(key, raw);
        profiles.set(model, { vaults, raw });
    } catch { /* A failed write must not add a trusted vault. */ }
}
