import type { Pair, PairFailure } from '@keewebx/p2p/pairing';
import { isLocalBackup } from './device-groups';
import { deviceNames } from './member-state';
import type { Device } from './store';

export type PairingFailure = PairFailure | 'create-first' | 'duplicate' | 'changed' | 'read-failed' | 'save-failed' | 'unconfirmed';
export type Replacement = 'replace' | 'admit-backup';
export type ConfirmReplacement = (action: Replacement) => Promise<boolean>;

export interface PairingStore {
    find(key: string): Promise<Device | undefined>;
    commit(device: Device, current: () => boolean, previous?: Device, action?: Replacement): Promise<Device>;
}

interface PairingAccess extends PairingStore {
    current(): boolean;
    foreground?(): Promise<boolean>;
    confirm?: ConfirmReplacement;
}

// A suspended browser can leave an IndexedDB request pending indefinitely.
// Time out only the read. An already started write may still commit.
async function lookup(read: Promise<Device | undefined>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            read,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('device read timeout')), 5000);
            })
        ]);
    } finally { clearTimeout(timer); }
}

// One record per attempt. The issuer can save as soon as we send join,
// so resolve any conflict on this device before releasing that message.
export function pairingRecord(access: PairingAccess) {
    // Pause between steps, never inside the bounded device read or a write.
    const ready = async () => (!access.foreground || await access.foreground()) && access.current();
    let scanning = false;
    let approved: { key: string; kind?: 'headless'; previous?: Device; action?: Replacement } | undefined;
    let installed: Device | undefined;
    let failure: PairingFailure | undefined;
    function reject(reason: PairingFailure) {
        failure = reason;
        return false;
    }

    return {
        async beforeJoin(key: string, kind?: 'headless', meshInvitation = false) {
            if (scanning || !access.current()) return false;
            scanning = true;
            let existing: Device | undefined;
            try { existing = await lookup(access.find(key)); }
            catch { return reject('read-failed'); }
            if (!await ready()) return false;
            if (!existing) {
                approved = { key, kind };
                return true;
            }
            if (existing.key !== key) return reject('changed');
            // A fresh Headless invitation follows a one-sided removal.
            // Two browsers may still have both halves of their pairing.
            if (kind !== 'headless' || !access.confirm) return reject('duplicate');
            const action = isLocalBackup(existing) && meshInvitation ? 'admit-backup' : 'replace';
            if (!await access.confirm(action) || !await ready()) return false;
            // Another tab could have changed the pairing while the prompt
            // was open. The write transaction checks the same pair again.
            let latest: Device | undefined;
            try { latest = await lookup(access.find(key)); }
            catch { return reject('read-failed'); }
            if (!await ready()) return false;
            if (latest?.key !== key || latest.secret !== existing.secret ||
                isLocalBackup(existing) !== isLocalBackup(latest)) return reject('changed');
            approved = { key, kind, previous: existing, action };
            return true;
        },
        async save({ key, secret, networkId, ownerKey, roster }: Pair, kind?: 'headless', proposed?: string) {
            // An issuing browser never runs beforeJoin. A scanner must finish
            // checking exactly the peer and role that reached this step.
            const requiresApproval = scanning || kind === 'headless';
            const matches = approved?.key === key && approved.kind === kind;
            if (!access.current() || (requiresApproval && !matches)) throw Error('inactive pairing');
            const previous = approved?.previous;
            const device = {
                key, secret, ...(networkId ? { networkId, ownerKey } : {}), ...(roster ? { roster } : {}),
                ...deviceNames('', proposed), ...(kind ? { kind } : {})
            };
            try {
                if (approved?.action === 'admit-backup' && !roster) throw Error('missing member list');
                await access.commit(device, () => access.current(), previous, approved?.action);
            } catch (error) {
                failure = 'save-failed';
                throw error;
            }
            // Storage preserves private aliases. Pairing can run without an
            // unlocked vault and may display only labels from this attempt.
            installed = device;
            return { device, replaced: !!previous };
        },
        get installed() { return installed; },
        reason(reason?: PairFailure) {
            return failure ?? (installed ? 'unconfirmed' : reason);
        }
    };
}
