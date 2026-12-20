import { useCallback, useEffect, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { canPairDevice } from './host';
import { runtime } from './runtime';
import { deviceDirectory, type Device, type DeviceDirectory } from './store';

const retryDelays = [500, 1500, 5000];
const readTimeout = 5000;
const samePair = (a: Device, b: Device) => a.key === b.key && a.secret === b.secret;

// Read the profile's device list independently of vaults and peer presence.
export function usePairedDevices(model: AppModel) {
    const sync = runtime(model);
    const version = sync.deviceListVersion;
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    const canPair = canPairDevice(model);
    const [paired, setPaired] = useState<Device>();
    const [known, setKnown] = useState<{ version: string; devices: Device[]; network?: DeviceDirectory['network']; rosterVersion?: number }>();
    const [failed, setFailed] = useState(false);
    const [request, refresh] = useState(0);
    const retry = useCallback(() => refresh(n => n + 1), []);

    useEffect(() => {
        const resume = () => { if (!document.hidden) retry(); };
        window.addEventListener('pageshow', resume);
        window.addEventListener('focus', resume);
        document.addEventListener('visibilitychange', resume);
        document.addEventListener('resume', resume);
        const stop = access.subscribeInvalidation(() => {
            setPaired(undefined);
            setKnown(undefined);
            retry();
        });
        return () => {
            stop();
            window.removeEventListener('pageshow', resume);
            window.removeEventListener('focus', resume);
            document.removeEventListener('visibilitychange', resume);
            document.removeEventListener('resume', resume);
        };
    }, [access, retry]);

    useEffect(() => {
        if (!canPair) {
            setPaired(undefined);
            setKnown(undefined);
            setFailed(false);
            return;
        }
        let attempt = 0;
        let timer: number | undefined;
        let active = true;
        function read() {
            const id = ++attempt;
            const current = () => active && id === attempt && access.isCurrent(epoch) &&
                version === sync.deviceListVersion && canPairDevice(model);
            if (!current()) return;
            const fail = () => {
                if (!current()) return;
                clearTimeout(timer);
                setFailed(true);
                if (id <= retryDelays.length) timer = window.setTimeout(read, retryDelays[id - 1]);
            };
            // An earlier read may never settle after the browser suspends
            // IndexedDB. A late completion cannot replace a newer result.
            timer = window.setTimeout(fail, readTimeout);
            void deviceDirectory({ includeRosterVersion: true }).then(({ network, devices: value, rosterVersion }) => {
                if (!current()) return;
                clearTimeout(timer);
                setFailed(false);
                setKnown({ version, network, devices: value, rosterVersion });
                setPaired(previous => previous && value.some(d => samePair(d, previous)) ? previous : undefined);
            }, fail);
        }
        read();
        return () => { active = false; clearTimeout(timer); };
    }, [model, sync, version, access, epoch, canPair, request]);

    function added(device: Device) {
        if (!access.isCurrent(epoch) || !canPairDevice(model)) return;
        setPaired(device);
        // Both sides have confirmed persistence. Do not wait on a second
        // storage read to show the row. Presence still comes from the session.
        setKnown(previous => {
            if (previous?.devices.some(d => samePair(d, device))) return previous;
            const others = previous?.devices.filter(d => d.key !== device.key) ?? [];
            return { version: sync.deviceListVersion, devices: [...others, device],
                network: previous?.network?.phase === 'joined' ? previous.network : undefined };
        });
        retry();
    }
    function removed(device: Device) {
        setPaired(previous => previous && samePair(previous, device) ? undefined : previous);
        setKnown(previous => previous && {
            ...previous, rosterVersion: undefined, devices: previous.devices.filter(d => !samePair(d, device))
        });
    }
    const list = canPair ? known?.devices ?? [] : [];
    function checkAgain() {
        if (!list.length) setKnown(undefined);
        if (canPairDevice(model)) sync.peerSessions.rescan();
        retry();
    }
    return { list, paired, added, removed, canPair, retry: checkAgain,
        network: canPair && !failed ? known?.network : undefined,
        rosterVersion: canPair && !failed ? known?.rosterVersion : undefined,
        failed: canPair && failed, loading: canPair && !list.length && known?.version !== version };
}
