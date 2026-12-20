import type { Pair, PairFailure } from '@keewebx/p2p/pairing';
import { deviceNames } from './member-state';
import type { Device } from './store';

export type PairingFailure = PairFailure | 'locked' | 'duplicate' | 'changed' | 'read-failed' | 'save-failed' | 'unconfirmed';
export type ConfirmReplacement = (label: Pick<Device, 'name' | 'key'>) => Promise<boolean>;

interface PairingAccess {
    current(): boolean;
    canManage(): boolean;
    confirm?: ConfirmReplacement;
    find(key: string): Promise<Device | undefined>;
    commit(device: Device, current: () => boolean, previous?: Device): Promise<Device>;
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
export function pairingRecord(alias: string, access: PairingAccess) {
    let previous: Device | undefined;
    let installed: Device | undefined;
    let failure: PairingFailure | undefined;
    const valid = () => access.current() && (!previous || access.canManage());
    function reject(reason: PairingFailure) {
        failure = reason;
        return false;
    }

    return {
        async beforeJoin(key: string, kind?: 'headless') {
            let existing: Device | undefined;
            try { existing = await lookup(access.find(key)); }
            catch { return reject('read-failed'); }
            if (!access.current()) return false;
            if (!existing) return true;
            if (!access.canManage()) return reject('locked');
            // A fresh Headless invitation follows a one-sided removal.
            // Two browsers may still have both halves of their pairing.
            if (kind !== 'headless' || !access.confirm) return reject('duplicate');
            if (!await access.confirm({ name: existing.name, key })) return false;
            if (!access.current() || !access.canManage()) return false;
            // Another tab could have changed the pairing while the prompt
            // was open. The write transaction checks the same pair again.
            let latest: Device | undefined;
            try { latest = await lookup(access.find(key)); }
            catch { return reject('read-failed'); }
            if (latest?.secret !== existing.secret) return reject('changed');
            previous = existing;
            return valid();
        },
        async save(peer: Pair, kind?: 'headless', proposed?: string) {
            const device = { ...peer, ...deviceNames(alias, proposed), ...(kind ? { kind } : {}) };
            try {
                installed = await access.commit(device, valid, previous);
            } catch (error) {
                failure = 'save-failed';
                throw error;
            }
            return { device: installed, replaced: !!previous };
        },
        get installed() { return installed; },
        reason(reason?: PairFailure) {
            return failure ?? (installed ? 'unconfirmed' : reason);
        }
    };
}
