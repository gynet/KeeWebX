import { normalizeDeviceVersion } from '@keewebx/p2p/session';
import type { Device } from './store';

type Write = (edit: (devices: Device[]) => boolean) => Promise<void>;

// This is the last release reported by this pairing, independent of presence,
// a database's revision and the owner-issued roster version.
export class DeviceVersions {
    private readonly latest = new Map<string, { secret: string; version: string; mesh?: string }>();

    constructor(private write: Write, private notify: () => void) {}

    get(device: Device) {
        const report = this.latest.get(device.key);
        return report?.secret === device.secret ? report.version : normalizeDeviceVersion(device.reportedVersion);
    }

    meshVersion(device: Device) {
        if (device.kind === 'headless') return;
        const report = this.latest.get(device.key);
        return report?.secret === device.secret ? report.mesh : normalizeDeviceVersion(device.reportedMeshVersion);
    }

    forget(key?: string) {
        if (key === undefined) this.latest.clear();
        else this.latest.delete(key);
    }

    reported(device: Device, value: string, current: () => boolean, component?: string) {
        const version = normalizeDeviceVersion(value);
        if (!version || !current()) return;
        const mesh = device.kind === 'headless' ? undefined : normalizeDeviceVersion(component);
        const report = { secret: device.secret, version, mesh };
        this.latest.set(device.key, report);
        this.notify();
        if (device.reportedVersion === version && device.reportedMeshVersion === mesh) return;
        // Updating display metadata must never block catalog traffic or
        // disconnect the device if browser storage is temporarily unavailable.
        void this.write(devices => {
            if (this.latest.get(device.key) !== report || !current()) return false;
            const peer = devices.find(d => d.key === device.key && d.secret === device.secret);
            if (!peer || (peer.reportedVersion === version && peer.reportedMeshVersion === mesh)) return false;
            peer.reportedVersion = version;
            // A reconnect to an older app supersedes the whole earlier report.
            if (mesh) peer.reportedMeshVersion = mesh;
            else delete peer.reportedMeshVersion;
            return true;
        }).catch(() => { /* Retry on the next connection. */ });
    }
}
