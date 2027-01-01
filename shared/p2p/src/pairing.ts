import { check, encode, hash, Identity, isDigest, nonce } from '@keewebx/crypto';
import { connect, normalizeDeviceName, Session } from './session';
import { UnansweredRelay } from './relay-fallback';
import { checkTurn, type DiscoveryMode, type Network, type PairTransport, type Route } from './transport';

import { TemporaryConsent, connectLifetime, type TemporaryPairEvents } from './temporary-pair';
export type { PairDeclaration, PairReview, TemporaryPairEvents } from './temporary-pair';
export { browserScope } from './temporary-pair';
export { pairingDirectMs } from './relay-fallback';

/** Each Sites request is for one canonical HTTPS DNS origin. KeeWebX hosts stay
 * reserved for the app and the separately pinned test page. */
export function isConnectLoginSite(value: string) {
    if (typeof value !== 'string' || value.length > 160) return false;
    try {
        const url = new URL(value);
        const host = url.hostname;
        return url.origin === value && url.protocol === 'https:' && !/(^|\.)keewebx\.app$/.test(host) &&
            /^[a-z]/.test(host.split('.').at(-1)!) && host.includes('.') &&
            host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    } catch { return false; }
}

export interface PairMembership {
    readonly networkId?: string;
    readonly ownerKey?: string;
}
export interface Pair extends PairMembership {
    key: string;
    secret: string;
    /** Both endpoints support owner-managed membership. */
    readonly roster?: true;
}
// Bind a scan to the device that issued the invitation. Two holders of a
// copied QR code must never be able to pair with each other.
const issuerTag = (secret: string, expiry: number, key: string) =>
    hash(encode('kwx2', secret, expiry, key).buffer);

const invitationLifetimeMs = 10 * 60 * 1000;
const discoveryMs = 12000;
const directMs = 25000;
const pairingStepMs = 15000;
// TURN includes candidates with the initial offer as well as the retry.
// Each endpoint may spend up to 15 seconds gathering before it can signal.
const bundledMs = 45000;
export type PairFailure = 'relay' | 'peer' | 'timeout' | 'expired' | 'handshake' | 'interrupted' | 'different-network' |
    'connect-disabled';
export type PairStage = 'negotiating' | 'retry' | 'turn_unanswered' | 'direct_connected' |
    'turn_connected' | 'custom_connected';

export function checkInvitationExpiry(expiry: number) {
    const remaining = expiry - Date.now();
    check(remaining > 0 && remaining <= invitationLifetimeMs, 'expired');
}

interface Invitation {
    version: 'kwx2' | 'kwx3' | 'kwx4';
    networkId?: string;
    expiry: number;
    secret: string;
    issuer: string;
    role?: 'browser' | 'headless';
}

async function newInvitation(me: Identity, membership: PairMembership | undefined, headless: boolean) {
    const expiry = Date.now() + invitationLifetimeMs, secret = nonce();
    const issuer = await issuerTag(secret, expiry, me.publicKey);
    if (!membership) return JSON.stringify(['kwx2', expiry, secret, issuer]);
    return JSON.stringify(['kwx3', expiry, secret, issuer, headless ? 'headless' : 'browser',
        headless ? null : membership.networkId ?? nonce()]);
}

// Validate a scanned invitation locally before opening storage or discovery.
export function parseInvitation(text: string): Invitation {
    check(text.length < 256, 'invitation');
    const parsed = JSON.parse(text);
    check(Array.isArray(parsed), 'invitation');
    const [version, expiry, secret, issuer, role, networkId] = parsed;
    check((version === 'kwx2' && parsed.length === 4 || version === 'kwx3' && parsed.length === 6) &&
        isDigest(secret) && isDigest(issuer), 'invitation');
    check(Number.isSafeInteger(expiry), 'invitation');
    checkInvitationExpiry(expiry);
    if (version === 'kwx2') return { version, expiry, secret, issuer };
    if (role === 'headless' && networkId === null) return { version, expiry, secret, issuer, role };
    check(role === 'browser' && isDigest(networkId), 'invitation');
    return { version, expiry, secret, issuer, role, networkId };
}

// Only the owner can add a device. Scanning a browser always means joining,
// even if it advertises the same network. Legacy roles arrive at approval.
function mayPair(current: PairMembership, local: string, scanning?: Invitation['role']) {
    if (!current.networkId) return true;
    return current.ownerKey === local && scanning !== 'browser';
}

type Purpose = 'pair' | 'pair-retry' | 'sync' | 'catalog' | 'notice' | 'revision' | 'enroll' | 'revoke' |
    'refresh' | 'introduce' | 'presence' | 'roster' | 'admit' | 'recovery';

/** Both runtimes address a departure to one recipient of one pairing. */
export function noticeInbox(pair: Pick<Pair, 'secret'>, recipient: string) {
    return hash(encode('inbox', pair.secret, recipient).buffer);
}

export async function route(secret: string, network: Network, purpose: Purpose): Promise<Route> {
    check(isDigest(secret), 'secret');
    // The room is also authenticated in the session transcript. Both endpoints
    // must choose the same TURN operator category and endpoint. Neither the URL
    // nor temporary credentials belong in the invitation or on discovery relays.
    const { requestRelay, relayOnly, ...config } = network;
    const { turn } = config;
    if (relayOnly) check(!!requestRelay && !turn, 'hosted relay access required');
    if (turn !== undefined) checkTurn(turn);
    const derive = (label: string) => hash((turn
        ? encode('kwx/turn/1', purpose, label, secret, turn.kind, turn.url)
        : encode(purpose, label, secret)).buffer);
    const [room, password] = await Promise.all([derive('room'), derive('password')]);
    if (turn) checkTurn(turn);
    const address: Route = { ...config, room, secret: password };
    if (requestRelay && !turn) {
        if (relayOnly) address.relayOnly = true;
        address.relayRoute = async signal => {
            const grant = await requestRelay(signal);
            signal.throwIfAborted();
            check(grant.kind === 'keewebx', 'unexpected relay provider');
            return route(secret, { ...config, turn: grant }, purpose);
        };
    }
    return address;
}

export interface PairEvents {
    /** An empty object means detached. Existing owners provide both fields. */
    membership?: PairMembership;
    /** Negotiate the initial device label without changing saved invitations. */
    role?: 'headless' | 'browser';
    deviceName?: string;
    invite(text: string): void;
    current(): boolean;
    compare(code: string): void;
    /** Scanner only. Check the approved issuer before join lets either endpoint persist the pairing. */
    beforeJoin?(key: string, kind?: 'headless'): Promise<boolean>;
    /** Optional application digest on the signed join. Scanner sends, issuer receives.
     * Never interpreted as a device membership or persisted on Pair. */
    joinContext?: string | ((digest: string) => void);
    /** A member can name the destination of an approval request on the signed
     * channel. This does not bind either peer to the network or set Pair fields. */
    requestTarget?: Required<PairMembership> | ((target: Required<PairMembership>) => void);
    /** Persist the local pairing. The peer may still fail to save or acknowledge it. */
    paired(pair: Pair, kind?: 'headless', name?: string): Promise<void>;
    /** Called only after local persistence and a verified receipt from the peer. */
    complete(): void;
    /** Diagnostic events carry no invitation, code, address or peer identity. */
    progress?(stage: PairStage): void;
    negotiating?(): void;
    /** Only a failed direct attempt reports a relay switch. Ordinary discovery retries omit the reason. */
    retrying?(reason?: 'relay'): void;
    failed(reason?: PairFailure): void;
}

function requestDestination(networkId: string, ownerKey: string) {
    check(isDigest(networkId) && typeof ownerKey === 'string' && /^04[0-9a-f]{128}$/.test(ownerKey),
        'invalid request destination');
    return { networkId, ownerKey };
}

async function temporaryInvitation(me: Identity, lifetime: number) {
    const expiry = Date.now() + lifetime;
    const secret = nonce();
    return JSON.stringify(['kwx4', expiry, secret, await issuerTag(secret, expiry, me.publicKey)]);
}

function parseTemporary(text: string): Invitation {
    check(typeof text === 'string' && text.length < 256, 'invitation');
    const value = JSON.parse(text);
    check(Array.isArray(value) && value.length === 4 && value[0] === 'kwx4' &&
        JSON.stringify(value) === text && Number.isSafeInteger(value[1]) && isDigest(value[2]) &&
        isDigest(value[3]), 'invitation');
    checkInvitationExpiry(value[1]);
    return { version: 'kwx4', expiry: value[1], secret: value[2], issuer: value[3] };
}

export function isTemporaryInvitation(text: string) {
    try { parseTemporary(text); return true; } catch { return false; }
}

export async function pairTemporary(transport: PairTransport, me: Identity, network: Network,
    invitation: string | undefined, events: TemporaryPairEvents) {
    const consent = new TemporaryConsent(events, me.publicKey);
    const { current, invite, failed, complete, negotiating, retrying, progress } = events;
    const job = await runPair(transport, me, 'kwx/pair/4', network, invitation,
        { current, invite, complete, negotiating, retrying, progress, consent,
            failed: reason => failed(reason, consent.incompatibleRole) });
    check(job.accept, 'missing approval');
    return { stop: job.stop, accept: job.accept };
}

export function pair(transport: PairTransport, me: Identity, scope: string, network: Network,
    invitation: string | undefined, events: PairEvents) {
    return runPair(transport, me, scope, network, invitation, events);
}

type PairEngineEvents = (PairEvents & { consent?: undefined }) |
    (Omit<PairEvents, 'compare' | 'paired'> & { consent: TemporaryConsent });

async function runPair(transport: PairTransport, me: Identity, scope: string, network: Network,
    invitation: string | undefined, events: PairEngineEvents) {
    const { consent } = events;
    const issuing = invitation === undefined;
    const membership = events.membership && { ...events.membership };
    const role = events.role ?? (membership ? 'browser' : undefined);
    const offerHeadless = issuing && role === 'headless';
    const detectHeadless = !issuing && role === 'browser';
    if (membership) {
        const detached = membership.networkId === undefined;
        check(scope === 'device' && (role === 'browser' || offerHeadless && detached) &&
            (detached ? membership.ownerKey === undefined : isDigest(membership.networkId)), 'invalid device membership');
    }
    const deviceName = events.deviceName === undefined ? undefined : normalizeDeviceName(events.deviceName);
    let proposedName: string | undefined;
    let kind: 'headless' | undefined;
    const text = invitation ?? await (consent
        ? temporaryInvitation(me, consent.local.role === 'connect' ? connectLifetime : invitationLifetimeMs)
        : newInvitation(me, membership, offerHeadless));
    const invited = consent ? parseTemporary(text) : parseInvitation(text);
    const { version, expiry, secret, issuer } = invited;
    const networked = version === 'kwx3';
    check(!networked || membership, 'device membership required');
    const { joinContext } = events;
    if (joinContext !== undefined) {
        check(!membership && !role && scope !== 'device' &&
            (issuing ? typeof joinContext === 'function' : isDigest(joinContext)), 'invalid join context');
    }
    const { requestTarget } = events;
    let destination: Required<PairMembership> | undefined;
    if (requestTarget !== undefined) {
        check(!membership && !role && scope !== 'device' && joinContext === undefined &&
            (issuing ? typeof requestTarget === 'function' : !!requestTarget && typeof requestTarget === 'object'),
            'invalid request target');
        if (typeof requestTarget !== 'function') {
            destination = requestDestination(requestTarget.networkId, requestTarget.ownerKey);
            check(destination.ownerKey !== me.publicKey, 'owner cannot relay a request');
        }
    }
    let networkId = invited.networkId;
    function current() {
        check(events.current() && (!consent || consent.active()), 'expired');
        checkInvitationExpiry(expiry);
    }
    current();
    if (membership && !mayPair(membership, me.publicKey, issuing ? undefined : invited.role)) {
        events.failed('different-network');
        return { stop() {}, accept: undefined };
    }
    // Use a separate room so an unanswered offer cannot swallow the new negotiation.
    const [address, fallback] = await Promise.all([
        route(secret, network, 'pair'), route(secret, network, 'pair-retry')
    ]);
    current();
    let session: Session, listener: Session | undefined;
    let retried = false, connected = false, listenerFailed = false;
    let renewed = false, found = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let key = '', remote = '', local = '', finished = false;
    let transcript = '', commitSent = false;
    let localSaved = false, peerSaved = false, committing = false;
    let onIssuerLeave: (() => void) | undefined;
    const timeout = setTimeout(() => fail('expired'), expiry - Date.now());
    function stop() {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        clearTimeout(watchdog);
        void session?.close();
        void listener?.close();
    }
    function fail(reason?: PairFailure) {
        if (finished) return;
        if (reason === 'timeout' && found && !connected) reason = 'peer';
        stop();
        events.failed(Date.now() >= expiry ? 'expired' : reason);
    }
    function watch(ms: number, action: () => void) {
        clearTimeout(watchdog);
        const timer = watchdog = setTimeout(() => {
            if (!finished && watchdog === timer) action();
        }, ms);
    }
    function watchStep() {
        watch(pairingStepMs, () => fail('interrupted'));
    }
    function promoteListener(next: Session) {
        const previous = session;
        session = next;
        listener = undefined;
        retried = true;
        // The scanner has moved to its one retry. Retire the original
        // session (including any TURN deadline) before it can cancel this one.
        void previous.close().catch(() => {});
    }
    function progress(stage: PairStage) {
        try { events.progress?.(stage); } catch { /* Diagnostics cannot interrupt pairing. */ }
    }
    async function retry(reason: 'relay' | 'peer' | 'timeout') {
        if (finished || connected) return;
        if (reason === 'peer') found = true;
        if (retried) return fail(reason);
        try {
            current();
            // A relay can drop before anyone scans. A new scanner always starts
            // in the original room, so restore both subscriptions under this QR.
            if (issuing && reason === 'relay') {
                if (renewed) return fail('relay');
                renewed = true;
                progress('retry');
                await Promise.all([session.close(), listener?.close()]);
                if (finished) return;
                current();
                listenerFailed = false;
                session = open();
                listener = open('passive');
                return;
            }
            retried = true;
            progress('retry');
            events.retrying?.();
            watch(bundledMs + (issuing ? directMs : 0), () => fail('timeout'));
            if (listener && !listenerFailed && reason === 'peer') {
                // The scanner may already be negotiating with our passive listener.
                promoteListener(listener);
            } else {
                // Release both relay leases and the old room name before rejoining.
                const standby = listener;
                listener = undefined;
                await Promise.all([session.close(), standby?.close()]);
                if (finished) return;
                current();
                session = open('bundled');
            }
        } catch { fail(reason); }
    }
    function complete() {
        if (finished || !localSaved || !peerSaved) return;
        try { current(); } catch { return fail('interrupted'); }
        stop();
        events.complete();
    }
    async function receipt() {
        if (!localSaved || !peerSaved || finished || onIssuerLeave) return;
        if (issuing) return complete();
        // The issuer can receive the reply and leave before send resolves.
        // Remember an orderly leave, but never let it hide a failed send.
        let left = false;
        onIssuerLeave = () => { left = true; };
        watchStep();
        try { await session.send(['saved']); } catch { return fail('interrupted'); }
        if (finished) return;
        if (left) return complete();
        // A send only queues the frame. Give the issuer time to verify it
        // and leave, with a bounded drain if the leave event is lost.
        onIssuerLeave = complete;
        watch(2000, complete);
    }
    async function finish() {
        if (!remote || !local || committing || finished) return;
        committing = true;
        // A local write may still commit after a timer fires. Retire the
        // network deadline until persistence settles.
        clearTimeout(watchdog);
        try {
            // The long-lived rendezvous secret does not appear in the invitation.
            const material = [remote, local].sort();
            const value = await hash((consent ? encode('kwx/paired/4', consent.digest, ...material)
                : encode('paired', ...material)).buffer);
            current();
            check(!finished, 'closed');
            if (events.consent) await events.consent.save(key, value);
            else {
                // A browser issuing an invitation owns the network. An unbound
                // Headless node adopts the scanning browser as its owner.
                const owner = issuing ? !offerHeadless : kind === 'headless';
                const peer: Pair = { key, secret: value, ...(networkId && {
                    networkId, ownerKey: owner ? me.publicKey : key, ...(networked && { roster: true })
                }) };
                await events.paired(peer, kind, proposedName);
            }
            current();
            check(!finished, 'closed');
            localSaved = true;
            // A silent peer must not leave a saved device waiting for the QR to expire.
            watchStep();
            if (issuing) await session.send(['saved']);
        } catch { return fail('interrupted'); }
        await receipt();
    }
    async function commitIfApproved() {
        if (!consent || !local || !remote || commitSent || finished) return;
        current();
        commitSent = true;
        watchStep();
        await session.send(['commit', consent.digest!]);
    }

    // Keep the original transcript for legacy peers and other pairing scopes.
    const context = JSON.stringify([scope, version, expiry, issuer,
        ...(networked ? [invited.role, invited.networkId ?? null] : [])]);
    function open(mode?: DiscoveryMode) {
        let negotiating = false, relaying = false;
        const attempt = connect(transport, mode ? fallback : address, me, context, undefined, {
            check: current,
            liveCatalog: offerHeadless || detectHeadless,
            deviceName,
            negotiating() {
                if (finished || connected || negotiating) return;
                if (attempt === listener) promoteListener(attempt);
                negotiating = found = true;
                progress('negotiating');
                events.negotiating?.();
                // Allow ICE a full attempt even when discovery was slow.
                if (!mode && !retried) watch(directMs, () => void retry('peer'));
                else if (issuing) watch(bundledMs, () => fail('peer'));
            },
            relaying() {
                // The relay attempt has its own bounded deadline. An earlier
                // discovery or direct timer must not tear down this invitation.
                clearTimeout(watchdog);
                relaying = true;
                events.retrying?.('relay');
            },
            unreachable(reason) {
                if (attempt === listener) {
                    // A standby subscription failure says nothing about the primary room.
                    if (reason === 'relay') listenerFailed = true;
                    else fail(reason);
                    return;
                }
                void retry(reason);
            },
            connected() {
                // Some adapters connect without first reporting negotiation.
                connected = true;
                if (attempt === listener) promoteListener(attempt);
                else void listener?.close();
                listener = undefined;
                progress(relaying || network.turn?.kind === 'keewebx' ? 'turn_connected' :
                    network.turn ? 'custom_connected' : 'direct_connected');
                watch(pairingStepMs, () => fail('handshake'));
            },
            async ready(peer, code, proof) {
                if (!issuing) check(await issuerTag(secret, expiry, peer) === issuer, 'issuer');
                current();
                check(!finished, 'closed');
                clearTimeout(watchdog);
                watchdog = undefined;
                key = peer;
                if (events.consent) {
                    transcript = proof;
                    watch(pairingStepMs, () => fail('handshake'));
                    await attempt.send(events.consent.announcement);
                } else events.compare(code);
            },
            async message(fields, bytes) {
                if (!consent && attempt.deviceNames && fields[0] === 'device-name') {
                    check(!bytes && fields.length === 2 && remote && local && !proposedName, 'unexpected device name');
                    proposedName = normalizeDeviceName(fields[1]);
                    await finish();
                    return;
                }
                if (!bytes && remote && local && fields.length === 1 && fields[0] === 'saved') {
                    check(!peerSaved && (consent ? committing : !attempt.deviceNames || proposedName), 'unexpected receipt');
                    peerSaved = true;
                    await receipt();
                    return;
                }
                if (consent) {
                    check(!bytes && key && !peerSaved, 'unexpected temporary packet');
                    if (consent.notifyDisabled) return fail('different-network');
                    if (consent.pending) {
                        const until = await consent.receive(fields, key, transcript, issuing, expiry);
                        if (consent.notifyDisabled) {
                            // Only answer a signed Connect declaration. Closing immediately after
                            // send can discard the queued refusal, so allow a bounded drain.
                            watch(2000, () => fail('different-network'));
                            try { await attempt.send(['connect-disabled']); }
                            catch { fail('different-network'); }
                            return;
                        }
                        if (!until) return fail('different-network');
                        if (!finished && !commitSent) watch(until - Date.now(), () => fail('expired'));
                        return;
                    }
                    if (consent.reviewingOwner && !remote && fields.length === 1 && fields[0] === 'connect-disabled') {
                        return fail('connect-disabled');
                    }
                    check(fields[1] === consent.digest, 'wrong consent');
                    if (fields[0] === 'consent') {
                        check(fields.length === 3 && !remote && isDigest(fields[2]), 'invalid consent');
                        remote = fields[2];
                        return commitIfApproved();
                    }
                    check(fields[0] === 'commit' && fields.length === 2 && commitSent && !committing, 'early commit');
                    await finish();
                    return;
                }
                const identified = detectHeadless && attempt.liveCatalog && fields.length === 3 && fields[2] === 'headless';
                check(!bytes && key && !remote && isDigest(fields[1]), 'pair');
                check(issuing ? local && fields[0] === 'join' : !local && fields[0] === 'approve', 'approval');
                if (issuing && networked) {
                    check(fields.length === 3 && isDigest(fields[2]), 'network join');
                    if (networkId && networkId !== fields[2]) return fail('different-network');
                    networkId = fields[2];
                } else if (typeof joinContext === 'function') {
                    check(fields.length === 3 && isDigest(fields[2]), 'missing join context');
                    joinContext(fields[2]);
                } else if (typeof requestTarget === 'function') {
                    check(fields.length === 4 && fields[3] !== key && fields[3] !== me.publicKey, 'invalid request target');
                    requestTarget(requestDestination(fields[2], fields[3]));
                } else check(fields.length === 2 || identified, 'pair');
                if (identified) kind = 'headless';
                remote = fields[1];
                if (!issuing) {
                    try {
                        if (networked) check(invited.role === (kind ?? 'browser'), 'unexpected device role');
                        if (membership) {
                            if (!mayPair(membership, me.publicKey, kind ?? 'browser')) return fail('different-network');
                            networkId ??= membership.networkId ?? nonce();
                        }
                        // A replacement can need an explicit user decision.
                        // Only the invitation deadline runs until that decision.
                        if (events.beforeJoin && !await events.beforeJoin(key, kind)) return fail('interrupted');
                        if (finished) return;
                        current();
                        watchStep();
                        local = nonce();
                        const join = ['join', local];
                        if (networked) {
                            check(networkId, 'missing device network');
                            join.push(networkId);
                        } else if (typeof joinContext === 'string') join.push(joinContext);
                        else if (destination) join.push(destination.networkId, destination.ownerKey);
                        await session.send(join);
                        if (finished) return;
                    } catch { return fail('interrupted'); }
                }
                // Both approve and join are now on the signed channel. Names
                // are optional labels, separate from the pairing secret.
                if (deviceName && attempt.deviceNames) {
                    watchStep();
                    await session.send(['device-name', deviceName]);
                    return;
                }
                await finish();
            },
            closed(error) {
                if (consent?.notifyDisabled) return fail('different-network');
                if (error === undefined && onIssuerLeave) return onIssuerLeave();
                // A lost answer can send just one side into the TURN room.
                // Reuse the original invitation's standby once, never after
                // a grant refusal, a successful connection or a second attempt.
                if (!connected && error instanceof UnansweredRelay) {
                    progress('turn_unanswered');
                    if (!mode) return void retry('peer');
                }
                fail(!connected && relaying ? 'peer' : connected && !key ? 'handshake' : 'interrupted');
            }
        }, mode);
        return attempt;
    }
    try {
        session = open();
        if (issuing) {
            // A silent first attempt gives the issuer no signal to switch rooms.
            // Listen without announcing until the scanner starts its one retry.
            listener = open('passive');
            events.invite(text);
        } else watch(network.turn ? bundledMs : discoveryMs, () => void retry('timeout'));
    } catch (e) { stop(); throw e; }
    async function accept() {
        try {
            current();
            if (consent) {
                check(key && !finished && !local, 'not comparing');
                const digest = await consent.approve();
                current();
                check(!finished, 'closed');
                local = nonce();
                await session.send(['consent', digest, local]);
                return await commitIfApproved();
            }
            check(issuing && !finished && !local && key, 'approval');
            local = nonce();
            // Only a browser that advertised support gets the additional
            // signed field. The device label never grants access to a vault.
            await session.send(offerHeadless && session.liveCatalog ? ['approve', local, 'headless'] : ['approve', local]);
        } catch { fail(); }
    }
    return { stop, accept: issuing || consent ? accept : undefined };
}
