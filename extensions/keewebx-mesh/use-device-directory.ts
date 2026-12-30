import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { canAccessDevices } from './host';
import { runtime } from './runtime';
import { forgetDirectory, readDirectory, recentDirectory } from './device-directory-cache';
import type { Device, DeviceDirectory } from './store';

const retryDelays = [500, 1500, 5000];
const sameLink = (a: Device, b: Device) => a.key === b.key && a.secret === b.secret;
type Known = Partial<DeviceDirectory> & { version: string; devices: Device[] };

// Read the profile's device list independently of vaults and peer presence.
export function useDeviceDirectory(model: AppModel) {
    const sync = runtime(model);
    const version = sync.deviceListVersion;
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    const canManageDevices = canAccessDevices(model);
    const [lastAdded, setLastAdded] = useState<Device>();
    const [known, setKnown] = useState<Known | undefined>(() => {
        const directory = recentDirectory(model);
        return directory && { version, ...directory };
    });
    const [failed, setFailed] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const manual = useRef<Promise<void> | undefined>(undefined);
    const pending = useRef<{ timer?: number; id: number }>({ id: 0 });
    const [request, refresh] = useState(0);
    const retry = useCallback(() => refresh(n => n + 1), []);

    useEffect(() => {
        const resume = () => { if (!document.hidden && !recentDirectory(model)) retry(); };
        window.addEventListener('pageshow', resume);
        window.addEventListener('focus', resume);
        document.addEventListener('visibilitychange', resume);
        document.addEventListener('resume', resume);
        const stop = access.subscribeInvalidation(() => {
            manual.current = undefined;
            setRefreshing(false);
            setLastAdded(undefined);
            setKnown(undefined);
            retry();
        });
        return () => {
            manual.current = undefined;
            stop();
            window.removeEventListener('pageshow', resume);
            window.removeEventListener('focus', resume);
            document.removeEventListener('visibilitychange', resume);
            document.removeEventListener('resume', resume);
        };
    }, [access, model, retry]);

    const load = useCallback(async function read(attempt = 0): Promise<void> {
        clearTimeout(pending.current.timer);
        const id = ++pending.current.id;
        const current = () => id === pending.current.id && access.isCurrent(epoch) &&
            version === sync.deviceListVersion && canAccessDevices(model);
        if (!current()) return;
        try {
            const directory = await readDirectory(model);
            if (!current() || !directory) return;
            setFailed(false);
            setKnown({ version, ...directory });
            setLastAdded(previous => previous && directory.devices.some(d => sameLink(d, previous)) ? previous : undefined);
        } catch {
            if (!current()) return;
            setFailed(true);
            if (attempt < retryDelays.length) {
                pending.current.timer = window.setTimeout(() => void read(attempt + 1), retryDelays[attempt]);
            }
        }
    }, [model, sync, version, access, epoch]);

    useEffect(() => {
        if (!canManageDevices) {
            manual.current = undefined;
            forgetDirectory(model);
            setLastAdded(undefined);
            setKnown(undefined);
            setFailed(false);
            setRefreshing(false);
            return;
        }
        void load();
        return () => { pending.current.id++; clearTimeout(pending.current.timer); };
    }, [model, canManageDevices, load, request]);

    function added(device: Device) {
        if (!access.isCurrent(epoch) || !canAccessDevices(model)) return;
        // A runtime notification may already have started the post-write read.
        if (version === sync.deviceListVersion) forgetDirectory(model);
        setLastAdded(device);
        // Both sides have confirmed persistence. Do not wait on a second
        // storage read to show the row. Presence still comes from the session.
        setKnown(previous => {
            if (previous?.devices.some(d => sameLink(d, device))) return previous;
            const others = previous?.devices.filter(d => d.key !== device.key) ?? [];
            return { version: sync.deviceListVersion, devices: [...others, device],
                network: previous?.network?.phase === 'joined' ? previous.network : undefined };
        });
        retry();
    }
    function removed(device: Device) {
        if (!access.isCurrent(epoch) || !canAccessDevices(model)) return;
        if (version === sync.deviceListVersion) forgetDirectory(model);
        setLastAdded(previous => previous && sameLink(previous, device) ? undefined : previous);
        setKnown(previous => previous && {
            ...previous, rosterVersion: undefined, devices: previous.devices.filter(d => !sameLink(d, device))
        });
        retry();
    }
    const list = canManageDevices ? known?.devices ?? [] : [];
    function checkAgain(): Promise<void> {
        if (manual.current) return manual.current;
        if (!access.isCurrent(epoch) || !canAccessDevices(model)) return Promise.resolve();
        forgetDirectory(model);
        setRefreshing(true);
        // Only an explicit refresh waits for both the directory and peer replies.
        // A failed read keeps its normal retry schedule while presence settles.
        const replies = Promise.resolve().then(() => sync.refreshDevices());
        const refresh = Promise.allSettled([load(), replies]).then(() => {
            if (manual.current !== refresh) return;
            manual.current = undefined;
            setRefreshing(false);
        });
        manual.current = refresh;
        return refresh;
    }
    return { list, lastAdded, added, removed, canManageDevices, retry: checkAgain, refreshing,
        network: canManageDevices && !failed ? known?.network : undefined,
        pendingOwnership: canManageDevices && !failed ? known?.pendingOwnership : undefined,
        rosterVersion: canManageDevices && !failed ? known?.rosterVersion : undefined,
        failed: canManageDevices && failed, loading: canManageDevices && !list.length && known?.version !== version };
}
