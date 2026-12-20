import { useCallback, useEffect, useState } from 'preact/hooks';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { canManageDevices, canPairDevice } from './host';
import { managementUnavailable } from './management';
import { runtime } from './runtime';
import { devices, type Device } from './store';

const retryDelays = [500, 1500, 5000];
const readTimeout = 5000;
const samePair = (a: Device, b: Device) => a.key === b.key && a.secret === b.secret;

// The list is local. A missing network, a quiet peer or a new heartbeat
// must never keep an unlocked browser from reading its saved pairings.
export function usePairedDevices(model: AppModel) {
    const sync = runtime(model);
    const version = sync.deviceListVersion;
    const access = getSessionAccess(model);
    const epoch = access.epoch;
    const canPair = canPairDevice(model);
    const canManage = canManageDevices(model);
    const unavailable = canPair && managementUnavailable(model);
    const [paired, setPaired] = useState<Device>();
    const [known, setKnown] = useState<{ version: string; devices: Device[] }>();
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
        if (!canManage) {
            setKnown(undefined);
            setFailed(false);
            if (!unavailable) return;
        }
        let attempt = 0;
        let timer: number | undefined;
        let active = true;
        function read() {
            const id = ++attempt;
            const current = () => active && id === attempt && access.isCurrent(epoch) && version === sync.deviceListVersion;
            const fail = () => {
                if (!current()) return;
                clearTimeout(timer);
                setFailed(true);
                if (id <= retryDelays.length) timer = window.setTimeout(read, retryDelays[id - 1]);
            };
            if (!canManageDevices(model)) {
                if (managementUnavailable(model)) return fail();
                // Storage recovered, but the remembered vault is still locked.
                // Re-evaluate access without reading the device table.
                return retry();
            }
            // An earlier read may never settle after the browser suspends
            // IndexedDB. A late completion cannot replace a newer result.
            timer = window.setTimeout(fail, readTimeout);
            void devices().then(value => {
                if (!current() || !canManageDevices(model)) return;
                clearTimeout(timer);
                setFailed(false);
                setKnown({ version, devices: value });
                setPaired(previous => previous && value.some(d => samePair(d, previous)) ? previous : undefined);
            }, fail);
        }
        read();
        return () => { active = false; clearTimeout(timer); };
    }, [model, sync, version, access, epoch, canManage, unavailable, request, retry]);

    function added(device: Device) {
        setPaired(device);
        // Both sides have confirmed persistence. Do not wait on a second
        // storage read to show the row. Presence still comes from the session.
        if (canManageDevices(model)) setKnown(previous => {
            if (previous?.devices.some(d => samePair(d, device))) return previous;
            const others = previous?.devices.filter(d => d.key !== device.key) ?? [];
            return { version: sync.deviceListVersion, devices: [...others, device] };
        });
    }
    function removed(device: Device) {
        setPaired(previous => previous && samePair(previous, device) ? undefined : previous);
        setKnown(previous => previous && {
            ...previous, devices: previous.devices.filter(d => !samePair(d, device))
        });
    }
    // A locked profile may show only the new pairing approved on this screen.
    const list = canManage ? known?.devices ?? [] : paired && canPair ? [paired] : [];
    function checkAgain() {
        if (!list.length) setKnown(undefined);
        if (canManageDevices(model)) sync.peerSessions.rescan();
        retry();
    }
    return { list, paired, added, removed, canPair, canManage, retry: checkAgain,
        failed: unavailable || (canManage && failed), loading: canManage && !list.length && known?.version !== version };
}
