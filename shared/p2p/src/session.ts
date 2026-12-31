import { check, encode, hash, Identity, isDigest, nonce, verify } from '@keewebx/crypto';
import { Channel, ChannelEvents, DiscoveryMode, PairTransport, Route, maxBytes, maxRevisionOriginBytes } from './transport';
import { openChannel } from './relay-fallback';

export interface DeviceNameEvents {
    deviceName?: string;
    named?(name: string): void | Promise<void>;
    deviceVersion?: string;
    componentVersion?: string;
    versioned?(version: string, componentVersion?: string): void | Promise<void>;
}

export function normalizeDeviceName(value: string): string {
    check(typeof value === 'string' && !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value), 'invalid device name');
    const name = value.trim();
    check(name.length > 0 && name.length <= 50, 'invalid device name');
    return name;
}

// Client releases are short SemVer labels. Missing or malformed metadata
// should never prevent an otherwise healthy catalog from going online.
export function normalizeDeviceVersion(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 48) return;
    const [release, build, extra] = value.split('+');
    const [core, ...suffix] = release.split('-');
    const numbers = core.split('.');
    if (numbers.length !== 3 || numbers.some(part => !/^(0|[1-9][0-9]*)$/.test(part))) return;
    const valid = (part: string) => /^[0-9A-Za-z-]+$/.test(part);
    if (extra !== undefined || (build !== undefined && !build.split('.').every(valid))) return;
    if (suffix.length && suffix.join('-').split('.').some(part => !valid(part) || /^0[0-9]+$/.test(part))) return;
    return value;
}

export interface Session {
    readonly connectionPath?: Channel['connectionPath'];
    readonly pendingLocalOffer?: boolean;
    readonly liveCatalog?: boolean;
    readonly interactiveCatalog?: boolean;
    readonly vaultReports?: boolean;
    readonly editorPolicies?: boolean;
    readonly revisionOrigin?: boolean;
    readonly deviceNames?: boolean;
    readonly deviceVersions?: boolean;
    readonly componentVersions?: boolean;
    readonly ownerTransfer?: boolean;
    readonly offlineVaults?: boolean;
    rename?(name: string): Promise<void>;
    /** Round-trip time in milliseconds, independent of application acknowledgements. */
    ping?(): Promise<number>;
    /** A cancellation can discard an unsent frame. Already dispatched frames retain their sequence. */
    send(fields: string[], bytes?: ArrayBuffer, beforeDispatch?: () => Promise<void>, signal?: AbortSignal): Promise<void>;
    close(): Promise<void>;
}

/** Only the handshake runs before both endpoints have proved possession of their keys.
 * Pairing sessions exchange confirmations only. Data sessions pin a previously approved key.
 */
export function connect(transport: PairTransport, route: Route, me: Identity, scope: string, peer: string | undefined,
    events: DeviceNameEvents & {
        check(): void;
        liveCatalog?: boolean;
        interactiveCatalog?: boolean;
        vaultReports?: boolean;
        editorPolicies?: boolean;
        revisionOrigin?: boolean;
        ownerTransfer?: boolean;
        offlineVaults?: boolean;
        offlineRole?: ChannelEvents['offlineRole'];
        negotiating?: ChannelEvents['negotiating'];
        fastFallback?: boolean;
        /** Permit one discovery restart if the pinned peer never enters the TURN room. */
        recoverUnansweredRelay?: boolean;
        relaying?(): void;
        unreachable?: ChannelEvents['unreachable'];
        connected?(): void;
        beforeHandshake?(): Promise<void>;
        ready(key: string, code: string, transcript: string): Promise<void>;
        message(fields: string[], bytes?: ArrayBuffer): Promise<void>;
        closed(error?: unknown): void;
    }, mode?: DiscoveryMode): Session {
    const challenge = nonce();
    let channel: Channel;
    let local = '', remote = '', other = '', transcript = '';
    let sent = 0, received = 0, established = false, closed = false;
    const guard = () => { check(!closed, 'closed'); events.check(); };
    // A tab can lose its membership while negotiating ICE or signing
    // the proof. Check again at the transport's actual dispatch boundary.
    const policy = events.beforeHandshake;
    const authorizeHandshake = policy && (async () => {
        guard();
        await policy();
        guard();
    });
    async function handshake(frame: string[]) {
        if (authorizeHandshake) await authorizeHandshake();
        guard();
        await channel.send(frame, undefined, authorizeHandshake);
    }
    const liveCatalog = events.liveCatalog === true;
    const interactiveCatalog = events.interactiveCatalog === true;
    const vaultReports = !!peer && events.vaultReports === true;
    const editorPolicies = !!peer && events.editorPolicies === true;
    const revisionOrigin = !!peer && events.revisionOrigin === true;
    let deviceName = events.deviceName === undefined ? undefined : normalizeDeviceName(events.deviceName);
    const deviceNames = deviceName !== undefined || events.named !== undefined;
    const deviceVersion = normalizeDeviceVersion(events.deviceVersion);
    const componentVersion = normalizeDeviceVersion(events.componentVersion);
    const deviceVersions = !!peer && (deviceVersion !== undefined || events.versioned !== undefined);
    const componentVersions = deviceVersions && (componentVersion !== undefined || events.versioned !== undefined);
    const ownerTransfer = !!peer && events.ownerTransfer === true;
    const offlineVaults = !!peer && events.offlineVaults === true;
    let versionsAgreed = false, componentsAgreed = false, versionReceived = false;
    let namesAgreed = false;
    let transferAgreed = false, offlineAgreed = false, reportsAgreed = false, policiesAgreed = false, originAgreed = false;
    channel = openChannel(transport, route, {
        liveCatalog,
        interactiveCatalog,
        vaultReports,
        editorPolicies,
        revisionOrigin,
        deviceNames,
        deviceVersions,
        componentVersions,
        ownerTransfer,
        offlineVaults,
        offlineRole: offlineVaults ? events.offlineRole : undefined,
        negotiating: events.negotiating && (() => {
            if (!closed && !local) events.negotiating?.();
        }),
        unreachable: events.unreachable && (reason => {
            if (!closed && !local) events.unreachable?.(reason);
        }),
        async connected(a, b) {
            guard();
            check(!local && isDigest(a) && isDigest(b) && a !== b, 'channel binding');
            local = a;
            remote = b;
            events.connected?.();
            await handshake(['hello', me.publicKey, challenge]);
        },
        async message(frame, payload) {
            guard();
            // Only a negotiated binary editor transfer can carry an extra
            // field. Keep the original bounds for every other frame and field.
            check(Array.isArray(frame) && frame.length <= 11 && frame.every((x, i) =>
                typeof x === 'string' && (i < 10 ? x.length <= 160 :
                    originAgreed && payload && x.length <= maxRevisionOriginBytes)), 'frame');
            const [kind, value, tag, ...fields] = frame;
            if (!other) {
                check(!payload && local && kind === 'hello' && frame.length === 3 && isDigest(tag) &&
                    value.length === 130 && value !== me.publicKey && (!peer || value === peer), 'peer');
                other = value;
                const endpoints = [[me.publicKey, challenge, local], [other, tag, remote]]
                    .sort(([a], [b]) => a < b ? -1 : 1);
                transcript = await hash(encode('channel', peer ? 'sync' : 'pair', route.room, scope, endpoints).buffer);
                const proof = await me.sign(encode('proof', transcript, me.publicKey));
                guard();
                return handshake(['proof', proof]);
            }
            if (!established) {
                check(!payload && kind === 'proof' && frame.length === 2, 'proof');
                await verify(other, encode('proof', transcript, other), value);
                guard();
                established = true;
                // Freeze the negotiation at proof time. A pairing has no
                // pinned peer yet and must wait for both approvals instead.
                namesAgreed = deviceNames && channel.deviceNames === true;
                versionsAgreed = deviceVersions && channel.deviceVersions === true;
                componentsAgreed = versionsAgreed && componentVersions && channel.componentVersions === true;
                transferAgreed = ownerTransfer && channel.ownerTransfer === true;
                offlineAgreed = offlineVaults && channel.offlineVaults === true;
                reportsAgreed = vaultReports && channel.vaultReports === true;
                policiesAgreed = editorPolicies && channel.editorPolicies === true;
                originAgreed = revisionOrigin && channel.revisionOrigin === true;
                if (peer && namesAgreed && deviceName) {
                    await session.send(['device-name', deviceName]);
                    guard();
                }
                if (versionsAgreed && deviceVersion) {
                    // Older peers require exactly two fields. Even when both
                    // sides support the extension, send just one version frame.
                    const report = ['device-version', deviceVersion];
                    if (componentsAgreed && componentVersion) report.push(componentVersion);
                    await session.send(report);
                    guard();
                }
                return events.ready(other, transcript.slice(0, 10).toUpperCase(), transcript);
            }
            check(kind === 'data' && value === String(received + 1) && fields.length, 'sequence');
            check(!payload || (payload instanceof Uint8Array && payload.length && payload.length <= maxBytes), 'size');
            const bytes = payload?.slice().buffer;
            const digest = bytes ? await hash(bytes) : '';
            await verify(other, encode('message', transcript, other, value, fields, digest), tag);
            guard();
            received++;
            if (peer && fields[0] === 'device-name') {
                check(namesAgreed && !payload && fields.length === 2, 'unexpected device name');
                const proposal = normalizeDeviceName(fields[1]);
                await events.named?.(proposal);
                return;
            }
            if (peer && fields[0] === 'device-version') {
                if (!versionsAgreed || versionReceived || payload) return;
                if (fields.length !== 2 && !(componentsAgreed && fields.length === 3)) return;
                const version = normalizeDeviceVersion(fields[1]);
                if (version) {
                    versionReceived = true;
                    await events.versioned?.(version, normalizeDeviceVersion(fields[2]));
                }
                return;
            }
            await events.message(fields, bytes);
        },
        closed(error) {
            if (closed) return;
            closed = true;
            events.closed(error);
        }
    }, mode, {
        // Pairing is interactive. All subsequent sessions already pin a peer.
        pairing: peer === undefined,
        fastFallback: events.fastFallback,
        recoverUnansweredRelay: events.recoverUnansweredRelay,
        current: guard,
        relaying: events.relaying,
        select(next) { route = next; }
    });
    // Heartbeats must not stall signed messages or consume sequence numbers.
    async function ping() {
        guard();
        check(established && channel.ping, 'not ready');
        const elapsed = await channel.ping();
        guard();
        return elapsed;
    }
    let queue = Promise.resolve();
    const session: Session = {
        get connectionPath() { return established && !closed ? channel.connectionPath : undefined; },
        get pendingLocalOffer() { return !closed && !local && channel.pendingLocalOffer === true; },
        get liveCatalog() { return liveCatalog && established && !closed && channel.liveCatalog === true; },
        get interactiveCatalog() {
            return interactiveCatalog && established && !closed && channel.interactiveCatalog === true;
        },
        get deviceNames() { return namesAgreed && !closed; },
        get deviceVersions() { return versionsAgreed && !closed; },
        get componentVersions() { return componentsAgreed && !closed; },
        get ownerTransfer() { return transferAgreed && !closed; },
        get offlineVaults() { return offlineAgreed && !closed; },
        get vaultReports() { return reportsAgreed && !closed; },
        get editorPolicies() { return policiesAgreed && !closed; },
        get revisionOrigin() { return originAgreed && !closed; },
        async rename(name) {
            guard();
            if (!peer || !deviceNames) return;
            deviceName = normalizeDeviceName(name);
            if (namesAgreed) await session.send(['device-name', deviceName]);
        },
        get ping() { return channel.ping && ping; },
        send(fields, bytes, beforeDispatch, signal) {
            queue = queue.then(async () => {
                guard();
                check(established && (!bytes || bytes.byteLength <= maxBytes), 'not ready');
                if (signal?.aborted) return;
                const seq = String(sent + 1);
                const digest = bytes ? await hash(bytes) : '';
                const tag = await me.sign(encode('message', transcript, me.publicKey, seq, fields, digest));
                guard();
                const cancelled = Symbol();
                const authorize = (beforeDispatch || signal) && (async () => {
                    if (beforeDispatch) await beforeDispatch();
                    guard();
                    if (signal?.aborted) throw cancelled;
                });
                try {
                    if (authorize) {
                        await authorize();
                        guard();
                        if (signal?.aborted) return;
                    }
                    await channel.send(['data', seq, tag, ...fields], bytes ? new Uint8Array(bytes) : undefined, authorize);
                    sent++;
                } catch (error) {
                    // Only our own pre-dispatch cancellation is recoverable.
                    // A transport error can mean the frame already left.
                    if (error !== cancelled) throw error;
                }
            });
            return queue;
        },
        close() { closed = true; return channel.close(); }
    };
    return session;
}
