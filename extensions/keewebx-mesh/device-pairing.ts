import type { Identity } from '@keewebx/crypto';
import { pair, type PairEvents } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { PairingFocus } from './pairing-focus';
import { pairingRecord, type ConfirmReplacement, type PairingFailure, type PairingStore } from './pairing-record';
import type { Device } from './store';

export interface DevicePairingEvents extends Pick<PairEvents, 'invite' | 'current' | 'compare' | 'negotiating' | 'retrying'> {
    confirmReplacement?: ConfirmReplacement;
    awaitingForeground?(): void;
    failed(reason?: PairingFailure): void;
    paired(device: Device): void;
}

interface PairingHost {
    transport: PairTransport;
    network: Network;
    name: string;
    membership?: PairEvents['membership'];
    identity(): Promise<Identity>;
    devices: PairingStore;
    active(): boolean;
    installed(device: Device, replaced: boolean): void;
    ended(): void;
}

// The device handshake owns its lifetime. Suspending vault transfers does
// not cancel a scanner waiting for the other device to confirm the code.
export function devicePairing(host: PairingHost, events: DevicePairingEvents) {
    let job: Awaited<ReturnType<typeof pair>> | undefined;
    let stopped = false;
    const focus = new PairingFocus(cancel);
    const active = () => !stopped && events.current() && host.active() && navigator.onLine !== false;
    const visible = () => active() && !document.hidden;
    const foreground = async () => active() &&
        focus.foreground(document.hidden, () => events.awaitingForeground?.());
    const record = pairingRecord({
        current: visible, foreground, confirm: events.confirmReplacement,
        find: key => host.devices.find(key),
        commit: (device, current, previous) => host.devices.commit(device, current, previous)
    });

    function stop() {
        if (stopped) return;
        stopped = true;
        document.removeEventListener('visibilitychange', visibility);
        focus.stop();
        job?.stop();
        host.ended();
    }
    function cancel() {
        if (stopped) return;
        stop();
        if (events.current()) events.failed(record.reason('interrupted'));
    }
    function visibility() {
        if (!active()) return cancel();
        if (!document.hidden) focus.resume();
        else if (!focus.hide()) cancel();
    }
    async function start(invitation?: string) {
        try {
            const identity = await host.identity();
            if (!visible()) throw Error('inactive pairing');
            document.addEventListener('visibilitychange', visibility);
            job = await pair(host.transport, identity, 'device', host.network, invitation, {
                current: () => active() && (!document.hidden || focus.canWait),
                role: 'browser', deviceName: host.name, membership: host.membership,
                invite: events.invite, negotiating: events.negotiating, retrying: events.retrying,
                compare(code) {
                    if (invitation !== undefined) focus.showCode();
                    events.compare(code);
                },
                async beforeJoin(key, kind) {
                    try {
                        if (kind === 'headless' && host.membership && !host.membership.networkId) {
                            stop();
                            events.failed('create-first');
                            return false;
                        }
                        return await foreground() && await record.beforeJoin(key, kind) && visible();
                    } finally { focus.stop(); }
                },
                async paired(peer, kind, proposed) {
                    const { device, replaced } = await record.save(peer, kind, proposed);
                    host.installed(device, replaced);
                },
                complete() {
                    if (!record.installed || !visible()) return cancel();
                    stop();
                    events.paired(record.installed);
                },
                failed(reason) {
                    if (stopped) return;
                    stop();
                    events.failed(record.reason(reason));
                }
            });
            if (stopped) job.stop();
            return { stop, accept: job.accept };
        } catch (error) {
            stop();
            throw error;
        }
    }
    return { start, cancel };
}
