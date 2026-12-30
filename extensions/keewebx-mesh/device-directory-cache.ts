import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { connectionCacheMs } from './connection-cache';
import { canAccessDevices } from './host';
import { runtime } from './runtime';
import { deviceDirectory, type DeviceDirectory } from './store';

const readTimeout = 5000;

interface DirectoryRead {
    value?: DeviceDirectory;
    result: Promise<DeviceDirectory | undefined>;
    current(): boolean;
    dispose(): void;
}

// Only a successful profile read can seed a remounted panel. Live presence,
// provisional additions and empty directories never populate this cache.
const reads = new WeakMap<ReturnType<typeof runtime>, DirectoryRead>();

export function forgetDirectory(model: AppModel) {
    reads.get(runtime(model))?.dispose();
}

function cached(model: AppModel) {
    const entry = reads.get(runtime(model));
    if (entry?.current()) return entry;
}

export function recentDirectory(model: AppModel) {
    return cached(model)?.value;
}

export function readDirectory(model: AppModel): Promise<DeviceDirectory | undefined> {
    const existing = cached(model);
    if (existing) return existing.result;
    forgetDirectory(model);
    if (!canAccessDevices(model)) return Promise.resolve(undefined);

    const sync = runtime(model);
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    const version = sync.deviceListVersion;
    let expires = Date.now() + readTimeout;
    let timer: number;
    let cancel: () => void;
    const valid = () => access.isCurrent(epoch) && sync.deviceListVersion === version && canAccessDevices(model);
    function dispose() {
        if (reads.get(sync) !== entry) return;
        reads.delete(sync);
        clearTimeout(timer);
        cancel();
        stopAccess();
        stopChanges();
    }
    const stopAccess = access.subscribeInvalidation(dispose);
    const stopChanges = sync.subscribe(() => { if (!valid()) dispose(); });
    // A suspended IndexedDB read may never settle. Share its deadline across
    // remounts and ignore completion after invalidation or a forced refresh.
    const timeout = new Promise<undefined>(resolve => {
        cancel = () => resolve(undefined);
        timer = window.setTimeout(cancel, readTimeout);
    });
    const result = Promise.race([deviceDirectory({ includeRosterVersion: true }), timeout]).then(directory => {
        if (reads.get(sync) !== entry) return undefined;
        clearTimeout(timer);
        if (!valid()) {
            dispose();
            return undefined;
        }
        // On wake, an overdue IDB success may beat the scheduled timeout.
        if (!directory || Date.now() >= expires) {
            dispose();
            throw new Error('Device list read timed out');
        }
        if (directory.devices.length) {
            entry.value = directory;
            expires = Date.now() + connectionCacheMs;
            timer = window.setTimeout(dispose, connectionCacheMs);
        } else dispose();
        return directory;
    }, error => {
        if (reads.get(sync) !== entry) return undefined;
        dispose();
        throw error;
    });
    const entry: DirectoryRead = { current: () => valid() && Date.now() < expires, dispose, result };
    reads.set(sync, entry);
    return result;
}
