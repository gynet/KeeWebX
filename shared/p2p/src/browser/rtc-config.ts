import { check } from '@keewebx/crypto';
import { checkTurn, type Network, type TurnGrant, turnServer } from '../transport';
import type { RoomOffers } from './rtc-offers';

// Firefox can report failed ICE in the same task as the first local answer
// when neither end has direct candidates. Trystero encrypts that answer
// asynchronously and discards it if the peer is closed first. Without it,
// the offerer never sees a remote description and cannot enter TURN.
const answerPublishMs = 500;
// Private to the encrypted discovery exchange. This optional SDP attribute
// conveys a timing hint, never permission, identity, credentials or a URL.
const relayIntent = 'a=x-keewebx-relay-only:1\r\n';

// Trystero can wait for receipt permission or a writable buffer between
// chunks. Timers may stall in a suspended tab. Check each actual write on
// this room's channels, without changing the global WebRTC prototypes.
function guardWrites(channel: RTCDataChannel, grant: TurnGrant) {
    const write = channel.send;
    Object.defineProperty(channel, 'send', {
        value(data: unknown) {
            checkTurn(grant);
            return Reflect.apply(write, channel, [data]);
        }
    });
}

// Trystero merges multiple ICE options and may have outstanding offers that
// aren't visible in room.getPeers(). Own the constructor and peers per room.
export function createRoomIce(network: Network, signal: AbortSignal, notify?: (localAnswer?: Promise<void>, relay?: boolean) => void,
    RTCPeerConnection = globalThis.RTCPeerConnection, offers?: RoomOffers, bundled = false) {
    check(typeof RTCPeerConnection === 'function', 'WebRTC unavailable');
    const { turn } = network;
    const signallingOnly = network.relayOnly === true;
    const relayOnly = signallingOnly || turn?.kind === 'keewebx';
    check(!signallingOnly || !turn, 'unexpected relay configuration');
    const peers = new Set<RTCPeerConnection>();
    const urls = signallingOnly ? [] : network.stun;
    const stun = new Set(urls.map(url => url.toLowerCase()));
    const iceServers: RTCIceServer[] = urls.map(urls => ({ urls }));
    if (turn) iceServers.push(turnServer(turn));

    function verify(config: RTCConfiguration) {
        check(!signal.aborted && network.turn === turn, 'ICE policy changed');
        if (relayOnly) check(config.iceTransportPolicy === 'relay', 'relay-only transport required');
        // Re-read the live grant even for direct traffic in a TURN-enabled room.
        const expected = turn && turnServer(turn);
        let found = false;
        for (const server of config.iceServers ?? []) {
            for (const url of [server.urls].flat()) {
                if (stun.has(url.toLowerCase())) {
                    check(!server.username && !server.credential, 'unexpected STUN credentials');
                    continue;
                }
                check(!found && expected && url === expected.urls && server.username === expected.username &&
                    server.credential === expected.credential, 'unexpected ICE server');
                found = true;
            }
        }
        check(!expected || found, 'missing ICE server');
    }

    let reported = false;
    class RoomPeer extends RTCPeerConnection {
        private relayRequested = false;
        private answerReady?: () => void;
        private publishUntil = 0;
        private pendingFailure?: ReturnType<typeof setTimeout>;
        constructor(config: RTCConfiguration = {}) {
            verify(config);
            super(config);
            // A constructor wrapper that drops new.target would bypass our
            // setConfiguration and data-channel guards.
            if (!RoomPeer.prototype.isPrototypeOf(this)) {
                this.close();
                throw Error('unverified peer implementation');
            }
            peers.add(this);
            this.checkConfiguration();
            const release = (event: Event) => {
                if (this.connectionState === 'connected' || this.iceConnectionState === 'connected' ||
                    this.iceConnectionState === 'completed') this.publishUntil = 0;
                if (this.connectionState !== 'failed' && this.iceConnectionState !== 'failed') return;
                const remaining = this.publishUntil - performance.now();
                if (remaining > 0 && event instanceof Event && peers.has(this)) {
                    // Both ICE and connection events reach Trystero. Deliver a single
                    // failure after the bounded send window, never after teardown.
                    event.stopImmediatePropagation();
                    this.pendingFailure ??= setTimeout(() => {
                        this.publishUntil = 0;
                        if (!signal.aborted && peers.has(this) &&
                            (this.connectionState === 'failed' || this.iceConnectionState === 'failed')) {
                            this.dispatchEvent(new Event(event.type));
                        }
                    }, remaining);
                    return;
                }
                this.close();
            };
            this.addEventListener('connectionstatechange', release, { signal });
            this.addEventListener('iceconnectionstatechange', release, { signal });
            if (turn) this.addEventListener('datachannel', event => this.guardChannel(event.channel), { signal });
            if (offers) this.addEventListener('signalingstatechange', () => {
                if (this.signalingState === 'stable' && this.localDescription?.type === 'answer') {
                    offers.answered(this.remoteDescription);
                }
            }, { signal });
            // A local offer alone doesn't establish that a peer is present.
            if (notify) this.addEventListener('signalingstatechange', () => {
                if (!reported && this.remoteDescription) {
                    reported = true;
                    notify(this.remoteDescription.type === 'offer'
                        ? new Promise<void>(resolve => { this.answerReady = resolve; }) : undefined, this.relayRequested);
                }
            }, { signal });
        }
        private guardChannel(channel: RTCDataChannel) {
            if (turn) {
                try { guardWrites(channel, turn); }
                catch {
                    this.close();
                    throw Error('unverified data channel');
                }
            }
            return channel;
        }
        override createDataChannel(label: string, options?: RTCDataChannelInit) {
            return this.guardChannel(super.createDataChannel(label, options));
        }
        override async setRemoteDescription(description: RTCSessionDescriptionInit) {
            if (offers?.retired(description)) throw Error('retired room offer');
            this.relayRequested = !turn && description.sdp?.endsWith(relayIntent) === true;
            if (this.relayRequested) description = { type: description.type, sdp: description.sdp!.slice(0, -relayIntent.length) };
            await super.setRemoteDescription(description);
        }
        override async setLocalDescription(description?: RTCLocalSessionDescriptionInit) {
            if (!turn && this.answerReady && this.remoteDescription?.type === 'offer' && !this.localDescription) {
                this.publishUntil = performance.now() + answerPublishMs;
            }
            // Werift can signal stable before it finishes gathering inside this call.
            const applied = await super.setLocalDescription(description);
            if (this.answerReady && this.localDescription?.type === 'answer') {
                const ready = this.answerReady;
                this.answerReady = undefined;
                // With trickling disabled Trystero also waits for candidates after this call.
                const gathered = () => {
                    if (this.iceGatheringState !== 'complete') return;
                    this.removeEventListener('icegatheringstatechange', gathered);
                    ready();
                };
                if (!bundled || this.iceGatheringState === 'complete') ready();
                else this.addEventListener('icegatheringstatechange', gathered, { signal });
            }
            return applied;
        }
        override setConfiguration(config: RTCConfiguration = {}) {
            verify(config);
            super.setConfiguration(config);
            this.checkConfiguration();
        }
        private checkConfiguration() {
            try {
                verify(this.getConfiguration());
            } catch {
                this.close();
                throw Error('unverified ICE configuration');
            }
        }
        override close() {
            clearTimeout(this.pendingFailure);
            if (peers.delete(this)) super.close();
        }
    }
    // Trystero exchanges localDescription. Keep its existing room discovery
    // and identity checks, using zero ICE servers and a relay-only policy
    // until the two peers rendezvous in the separately bound TURN room.
    class SignallingPeer extends RoomPeer {
        override get localDescription() {
            const local = super.localDescription;
            return local && new RTCSessionDescription({ type: local.type, sdp: local.sdp + relayIntent });
        }
    }
    const rtcConfig: RTCConfiguration = { iceServers };
    if (relayOnly) rtcConfig.iceTransportPolicy = 'relay';
    return {
        turn,
        rtcConfig,
        rtcPolyfill: signallingOnly ? SignallingPeer : RoomPeer,
        get pendingLocalOffer() {
            if (signal.aborted || reported) return false;
            // Werift may still be gathering ICE inside setLocalDescription.
            // Inspect the live state, not the completion of that promise.
            for (const pc of peers) {
                if (pc.signalingState === 'have-local-offer' && !pc.remoteDescription) return true;
            }
            return false;
        },
        checkPeer(pc?: RTCPeerConnection) {
            if (pc) check(peers.has(pc), 'unexpected peer connection');
            verify(pc ? pc.getConfiguration() : rtcConfig);
        },
        stop() {
            for (const pc of peers) {
                try { pc.close(); } catch { /* Keep tearing down the other offers and the room. */ }
            }
            peers.clear();
        }
    };
}
