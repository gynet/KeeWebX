import type { Identity } from '@keewebx/crypto';
import { TemporaryAdmission } from './temporary-admission';
import type { BrowserPairAction } from 'app/extension-host/sync-contribution';
import { pair, pairTemporary, isTemporaryInvitation, type PairReview, type PairEvents, type PairFailure, type PairStage } from '@keewebx/p2p/pairing';
import type { Network, PairTransport } from '@keewebx/p2p/transport';
import { applicantVersion, memberApplicantVersion, pairForRequest, parseDeviceInvitation, type MemberInvitationHost } from './member-invitation';
import { pairApplicant } from './applicant-pairing';
import { PairingFocus } from './pairing-focus';
import { pairingDiagnostics } from './pairing-diagnostics';
import type { PairLogEvent } from './connection-log';
import { pairingRecord, type ConfirmReplacement, type PairingFailure, type PairingStore } from './pairing-record';
import type { Device } from './store';

export interface DevicePairingEvents extends Pick<PairEvents, 'invite' | 'current' | 'negotiating' | 'retrying'> {
    temporary?: boolean;
    browser?: BrowserPairAction;
    connectDisabled?: boolean;
    compare(code: string, review?: PairReview): void;
    showJoinCode?: 'owner' | 'member';
    expectHeadless?: boolean;
    verifying?(): void;
    confirmReplacement?: ConfirmReplacement;
    awaitingForeground?(): void;
    failed(reason?: PairingFailure, incompatibleRole?: PairReview['remote']['role']): void;
    paired(device: Device): void;
    requested?(): void;
}

interface PairingHost extends MemberInvitationHost {
    transport: PairTransport;
    network: Network;
    identity(): Promise<Identity>;
    devices: PairingStore;
    active(): boolean;
    verify?(): Promise<void>;
    installed(device: Device, replaced: boolean): void;
    ended(): void;
}

// The device handshake owns its lifetime. Suspending vault transfers does
// not cancel a scanner waiting for the other device to confirm the code.
export function devicePairing(host: PairingHost, events: DevicePairingEvents) {
    let job: Awaited<ReturnType<typeof pair>> | undefined;
    let stopped = false;
    let admission: TemporaryAdmission | undefined;
    const trace = pairingDiagnostics(host.network);
    const focus = new PairingFocus(cancel);
    const active = () => !stopped && events.current() && host.active() && navigator.onLine !== false;
    const visible = () => active() && !document.hidden;
    const foreground = async () => active() &&
        focus.foreground(document.hidden, () => events.awaitingForeground?.());
    const record = pairingRecord({
        current: visible, foreground, confirm: events.confirmReplacement,
        find: key => host.devices.find(key),
        commit: (device, current, previous, action) => host.devices.commit(device, current, previous, action)
    });

    function stop(event: PairLogEvent) {
        if (stopped) return;
        stopped = true;
        trace.end(event);
        document.removeEventListener('visibilitychange', visibility);
        focus.stop();
        job?.stop();
        host.ended();
    }
    function cancel() {
        if (stopped) return;
        stop('pair.cancelled');
        if (events.current()) events.failed(admission?.committed ? 'unconfirmed' : record.reason('interrupted'));
    }
    function visibility() {
        if (!active()) return cancel();
        if (!document.hidden) focus.resume();
        else if (!focus.hide()) cancel();
    }
    async function start(invitation?: string) {
        try {
            trace.begin(invitation === undefined);
            const temporary = invitation === undefined ? events.temporary : isTemporaryInvitation(invitation);
            const scanned = temporary || invitation === undefined ? undefined : parseDeviceInvitation(invitation);
            const identity = await host.identity();
            if (!visible()) throw Error('inactive pairing');
            document.addEventListener('visibilitychange', visibility);
            const common = {
                current: () => active() && (!document.hidden || focus.canWait),
                invite: events.invite, negotiating: events.negotiating, retrying: events.retrying,
                progress(stage: PairStage) {
                    trace.record(`pair.${stage}`);
                    if (stage === 'direct_connected' || stage === 'custom_connected' || stage === 'turn_connected') {
                        events.verifying?.();
                    }
                },
                compare(code: string, review?: PairReview) {
                    trace.record('pair.compare');
                    if (review || invitation !== undefined) focus.showCode();
                    events.compare(code, review);
                },
                failed(reason?: PairFailure, incompatibleRole?: PairReview['remote']['role']) {
                    if (stopped) return;
                    const failure = admission?.committed ? 'unconfirmed' : record.reason(reason);
                    stop(failure ? `pair.failed.${failure}` : 'pair.failed');
                    if (incompatibleRole) events.failed(failure, incompatibleRole);
                    else events.failed(failure);
                }
            };
            if (temporary) {
                const gate = admission = new TemporaryAdmission(host, identity, record, visible, events.browser);
                job = await pairTemporary(host.transport, identity, trace.network, invitation, {
                    ...common, declaration: gate.declaration, connectOrigin: gate.connectOrigin,
                    connectDisabled: gate.connectOrigin ? undefined : events.connectDisabled,
                    async beforeAccept(review) {
                        if (!visible()) return false;
                        try { return await gate.approve(review) && visible(); }
                        finally { focus.stop(); }
                    },
                    paired: (peer, review) => gate.commit(peer, review),
                    complete() {
                        if (!gate.committed || !visible()) return cancel();
                        stop(record.installed || gate.notifyBrowser ? 'pair.complete' : 'pair.requested');
                        if (record.installed) events.paired(record.installed);
                        else {
                            events.requested?.();
                            gate.notifyBrowser?.();
                        }
                    }
                });
            } else if (host.memberInvite || events.showJoinCode === 'member' || scanned?.version === 'kwxm1' ||
                scanned?.version === memberApplicantVersion) {
                job = await pairForRequest(host.transport, identity, trace.network, host, scanned, {
                    ...common, visible, showRequest: events.showJoinCode === 'member',
                    async beforeJoin() {
                        try { return await foreground() && visible(); }
                        finally { focus.stop(); }
                    },
                    complete() {
                        if (!visible()) return cancel();
                        stop('pair.requested');
                        events.requested?.();
                    }
                });
            } else {
                const device: PairEvents = {
                    ...common, deviceName: host.name,
                    async beforeJoin(key, kind) {
                        try {
                            if (events.expectHeadless && kind !== 'headless') return false;
                            if (kind === 'headless' && host.membership && !host.membership.networkId) {
                                stop('pair.failed.create-first');
                                events.failed('create-first');
                                return false;
                            }
                            const meshInvitation = scanned?.version === 'kwx3' && scanned.role === 'headless' &&
                                host.membership?.ownerKey === identity.publicKey;
                            return await foreground() && await record.beforeJoin(key, kind, meshInvitation) && visible();
                        } finally { focus.stop(); }
                    },
                    async paired(peer, kind, proposed) {
                        const { device, replaced } = await record.save(peer, kind, proposed);
                        host.installed(device, replaced);
                    },
                    complete() {
                        if (!record.installed || !visible()) return cancel();
                        stop('pair.complete');
                        events.paired(record.installed);
                    }
                };
                job = events.showJoinCode || scanned?.version === applicantVersion
                    ? await pairApplicant(host.transport, identity, trace.network, host.membership, scanned, device, visible)
                    : await pair(host.transport, identity, 'device', trace.network, invitation,
                        { ...device, role: 'browser', membership: host.membership });
            }
            if (stopped) job.stop();
            return { stop: () => stop('pair.cancelled'), accept: job.accept };
        } catch (error) {
            stop('pair.failed');
            throw error;
        }
    }
    return { start, cancel };
}
