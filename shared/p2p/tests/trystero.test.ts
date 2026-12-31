import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { ChannelInterrupted, createTurnGrant, type ChannelEvents, type TurnGrant, type TurnKind } from '@keewebx/p2p/transport';
import type { ActionReceiveContext, SendOptions } from 'trystero';
import type { DiscoveryReporter } from '../src/browser/rtc-discovery';

const address = { room: nonce(), secret: nonce(), relays: ['wss://example.org'], stun: ['stun:example.org'] };
const description = () => ({ sdp: 'a=fingerprint:sha-256 ' + nonce().match(/../g)!.join(':') + '\r\n' });

class TestPeer extends EventTarget {
    connectionState?: RTCPeerConnectionState;
    iceConnectionState?: RTCIceConnectionState;
    localDescription: { sdp: string; type?: RTCSdpType } = description();
    remoteDescription: { sdp: string; type?: RTCSdpType } = description();
    signalingState: RTCSignalingState = 'stable';
    iceGatheringState: RTCIceGatheringState = 'new';
    gathering?: Promise<void>;
    async setRemoteDescription(value: RTCSessionDescriptionInit) {
        this.remoteDescription = { ...value, sdp: value.sdp ?? '' };
        this.signalingState = value.type === 'offer' ? 'have-remote-offer' : 'stable';
        this.dispatchEvent(new Event('signalingstatechange'));
    }
    answer() {
        this.localDescription = { ...description(), type: 'answer' };
        this.signalingState = 'stable';
        this.dispatchEvent(new Event('signalingstatechange'));
    }
    async setLocalDescription() {
        this.answer();
        await this.gathering;
    }
    sctp = { transport: { iceTransport: new EventTarget() } };
    closed = mock(() => {});
    write = mock(() => {});
    createDataChannel() { return { send: this.write }; }
    constructor(private config: RTCConfiguration = {}) { super(); }
    getConfiguration() { return this.config; }
    setConfiguration(config: RTCConfiguration) { this.config = config; }
    async getStats(): Promise<RTCStatsReport> { return new Map(); }
    close() { this.closed(); }
}
const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
beforeEach(() => {
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: TestPeer });
});
afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'RTCPeerConnection', original);
    else Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
});

function room(config: { trickleIce: boolean; passive: boolean; rtcConfig: RTCConfiguration;
    rtcPolyfill: typeof TestPeer; relayConfig: { urls: string[] } }) {
    let error!: (event: { code: string }) => void;
    let joined!: (event: { peerId: string }) => void;
    let message!: (data: unknown, ctx: { peerId: string; metadata?: unknown }) => void;
    let receive!: (ctx: Partial<ActionReceiveContext>) => boolean | Promise<boolean>;
    const connection = new config.rtcPolyfill(config.rtcConfig);
    const ice = connection.sctp.transport.iceTransport;
    const peer = { direct: true, connection };
    const sent: SendOptions[] = [];
    const action = {
        onReceive(handler: typeof receive) { receive = handler; },
        onMessage(handler: typeof message) { message = handler; },
        async send(_data: unknown, options: SendOptions) { sent.push(options); }
    };
    function capability() {
        let feature!: typeof message;
        let admit!: typeof receive;
        return {
            onReceive(handler: typeof receive) { admit = handler; },
            onMessage(handler: typeof message) { feature = handler; },
            send: mock(async (_version: string, _options: SendOptions) => {}),
            message: (data: unknown, peerId = 'a', metadata?: unknown) => feature(data, { peerId, metadata }),
            receive: (ctx: Partial<ActionReceiveContext>) => admit({ peerId: 'a', ...ctx })
        };
    }
    const live = capability(), picker = capability(), vaultReports = capability(), editorPolicies = capability(), revisionOrigin = capability();
    const names = capability(), deviceVersions = capability(), componentVersions = capability();
    const ownerTransfer = capability(), offlineVaults = capability();
    return {
        peer, ice, sent, action, connection, live, picker, vaultReports, editorPolicies, revisionOrigin, names,
        deviceVersions, componentVersions, ownerTransfer, offlineVaults,
        ping: mock(async (_target: string) => 23),
        feature: live.message, admitFeature: live.receive,
        receive: (ctx: Partial<ActionReceiveContext>) => receive({ peerId: 'a', ...ctx }),
        message: (data: unknown, metadata?: unknown) => message(data, { peerId: 'a', metadata }),
        config, fail(code: string) { error({ code }); }, join() { joined({ peerId: 'a' }); },
        onError(handler: typeof error) { error = handler; },
        onPeerJoin(handler: typeof joined) { joined = handler; },
        onPeerLeave() {}, leave: mock(async () => {}),
        getPeers: () => ({ a: peer }),
        makeAction: (name: string) => {
            switch (name) {
                case 'kwxLive': return live;
                case 'kwxPicker': return picker;
                case 'kwxReports': return vaultReports;
                case 'kwxPolicy': return editorPolicies;
                case 'kwxOrigin': return revisionOrigin;
                case 'kwxName': return names;
                case 'kwxVersion': return deviceVersions;
                case 'kwxVersion2': return componentVersions;
                case 'kwxTransfer': return ownerTransfer;
                case 'kwxOffline': return offlineVaults;
                default: return action;
            }
        }
    };
}
let latest: ReturnType<typeof room>;
let sockets: Record<string, { readyState: number; url: string }> = {};
mock.module('trystero', () => ({
    joinRoom: (config: Parameters<typeof room>[0]) => latest = room(config),
    getRelaySockets: () => sockets
}));
const { trystero, rtcDiagnostics, rtcTransport, onBrowserDiscovery, onBrowserRoute } = await import('../src/browser/trystero');

test('a constructor wrapper that bypasses the room guards cannot leave an active offer', () => {
    let unguarded: TestPeer | undefined;
    const wrapper = new Proxy(TestPeer, {
        construct(target, args) { return unguarded = new target(...args); }
    });
    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: wrapper });
    expect(() => trystero.open(address, {
        async connected() {}, async message() {}, closed() {}
    })).toThrow('unverified peer implementation');
    expect(unguarded?.closed).toHaveBeenCalledTimes(1);
});

test('only pre-join relay and peer failures reach pairing, including when join and error are queued together', async () => {
    const log: string[] = [];
    const events: ChannelEvents = {
        unreachable(reason) { log.push(reason); }, async connected() { log.push('connected'); },
        async message() {}, closed() { log.push('closed'); }
    };
    const channel = trystero.open(address, events);
    expect(latest.config.trickleIce).toBe(true);
    latest.fail('decrypt-failed');
    latest.fail('handshake-failed');
    latest.fail('relay-failed');
    latest.fail('peer-connect-failed');
    latest.join();
    latest.fail('relay-failed');
    latest.fail('peer-connect-failed');
    await Bun.sleep(0);
    expect(log).toEqual(['peer', 'connected']);
    await channel.close();
    latest.fail('peer-connect-failed');
    await Bun.sleep(0);
    expect(log).toEqual(['peer', 'connected', 'closed']);
});

test('wait for the configured relay to recover and ignore late failures after cancel', async () => {
    jest.useFakeTimers();
    const errors: string[] = [];
    const channel = trystero.open(address, {
        unreachable(reason) { errors.push(reason); }, async connected() {}, async message() {}, closed() {}
    });
    try {
        latest.fail('relay-failed');
        jest.advanceTimersByTime(3000);
        await Promise.resolve();
        expect(errors).toEqual([]);
        sockets = { current: { url: 'wss://example.org/', readyState: 1 } };
        jest.advanceTimersByTime(2000);
        await Promise.resolve();
        expect(errors).toEqual([]);
        sockets = { other: { url: 'wss://other.example.org/', readyState: 1 } };
        latest.fail('relay-failed');
        jest.advanceTimersByTime(5000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(errors).toEqual(['relay']);
        latest.fail('relay-failed');
        await channel.close();
        jest.advanceTimersByTime(5000);
        await Promise.resolve();
        expect(errors).toEqual(['relay']);
    } finally { await channel.close(); sockets = {}; jest.useRealTimers(); }
});

test('a failed relay cannot mask a working native socket with a bare host URL', async () => {
    jest.useFakeTimers();
    const unreachable = mock(() => {});
    const channel = trystero.open({ ...address, relays: ['wss://stalled.example', 'wss://working.example'] },
        { ...events, unreachable });
    try {
        sockets = {
            stalled: { url: 'wss://stalled.example/', readyState: 0 },
            invalid: { url: 'malformed', readyState: 1 },
            working: { url: 'wss://working.example', readyState: 1 }
        };
        latest.fail('relay-failed');
        jest.advanceTimersByTime(5000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(unreachable).not.toHaveBeenCalled();
        sockets.working.readyState = 3;
        latest.fail('relay-failed');
        jest.advanceTimersByTime(5000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(unreachable.mock.calls).toEqual([['relay']]);
    } finally { await channel.close(); sockets = {}; jest.useRealTimers(); }
});

test('repeated discovery failures cannot keep postponing an offline diagnosis', async () => {
    jest.useFakeTimers();
    const unreachable = mock(() => {});
    const channel = trystero.open(address, { ...events, unreachable });
    try {
        for (let i = 0; i < 5; i++) {
            latest.fail('relay-failed');
            jest.advanceTimersByTime(1000);
            await Promise.resolve();
        }
        expect(unreachable).toHaveBeenCalledTimes(1);
        expect(unreachable).toHaveBeenCalledWith('relay');
        expect(rtcDiagnostics.snapshot().failure).toBe('discovery');
    } finally { await channel.close(); jest.useRealTimers(); }
});

test('a local offer is not evidence of discovery, and a remote description survives a pending relay warning', async () => {
    jest.useFakeTimers();
    const log: string[] = [];
    try {
        const channel = trystero.open(address, {
            negotiating() { log.push('found'); }, unreachable(reason) { log.push(reason); },
            async connected() {}, async message() {}, closed() {}
        });
        const peer = latest.connection;
        Object.defineProperty(peer, 'remoteDescription', { configurable: true, value: null });
        const signal = () => peer.dispatchEvent(new Event('signalingstatechange'));
        latest.fail('relay-failed');
        expect(channel.pendingLocalOffer).toBe(false);
        peer.signalingState = 'have-local-offer';
        signal();
        await Promise.resolve();
        expect(channel.pendingLocalOffer).toBe(true);
        expect(log).toEqual([]);
        Object.defineProperty(peer, 'remoteDescription', { value: description() });
        peer.signalingState = 'stable';
        signal();
        signal();
        await Promise.resolve();
        jest.advanceTimersByTime(5000);
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(log).toEqual(['found']);
        expect(channel.pendingLocalOffer).toBe(false);
        await channel.close();
    } finally {
        jest.useRealTimers();
    }
});

test('pending local offers belong only to live peer connections in their own room', async () => {
    const first = trystero.open(address, events);
    const room = latest;
    const second = trystero.open({ ...address, room: nonce() }, events);
    try {
        const offer = () => {
            const peer = new room.config.rtcPolyfill(room.config.rtcConfig);
            Object.defineProperty(peer, 'remoteDescription', { value: null });
            peer.signalingState = 'have-local-offer';
            return peer;
        };
        const peer = offer();
        expect(first.pendingLocalOffer).toBe(true);
        expect(second.pendingLocalOffer).toBe(false);
        peer.close();
        expect(first.pendingLocalOffer).toBe(false);
        offer();
        const closing = first.close();
        expect(first.pendingLocalOffer).toBe(false);
        await closing;
    } finally { await first.close(); await second.close(); }
});

test('both sides bundle ICE on retry using only the configured services, and only the scanner announces', async () => {
    for (const mode of ['passive', 'bundled'] as const) {
        const channel = trystero.open(address, { async connected() {}, async message() {}, closed() {} }, mode);
        expect(latest.config.passive).toBe(mode === 'passive');
        expect(latest.config.trickleIce).toBe(false);
        expect(latest.config.relayConfig.urls).toEqual(address.relays);
        expect(latest.config.rtcConfig.iceServers).toEqual([{ urls: address.stun[0] }]);
        await channel.close();
    }
});

test.each([undefined, 'bundled', 'passive'] as const)('the answering peer reports discovery before its answer is ready (%s)', async mode => {
    const ready = mock(() => {});
    const negotiating = mock((answer?: Promise<void>) => { void answer?.then(ready); });
    const channel = trystero.open(address, { ...events, negotiating }, mode);
    const gathering = Promise.withResolvers<void>();
    try {
        const peer = latest.connection;
        await peer.setRemoteDescription({ type: 'offer', sdp: description().sdp });
        expect(negotiating).toHaveBeenCalledTimes(1);
        peer.gathering = gathering.promise;
        peer.iceGatheringState = 'gathering';
        const applied = peer.setLocalDescription();
        expect(peer.signalingState).toBe('stable');
        await Promise.resolve();
        expect(ready).not.toHaveBeenCalled();
        gathering.resolve();
        await applied;
        expect(ready).toHaveBeenCalledTimes(mode ? 0 : 1);
        peer.iceGatheringState = 'complete';
        peer.dispatchEvent(new Event('icegatheringstatechange'));
        await Promise.resolve();
        expect(ready).toHaveBeenCalledTimes(1);
    } finally { gathering.resolve(); await channel.close(); }
});

function stats(local = 'host', remote = 'prflx') {
    return new Map<string, Record<string, unknown>>([
        ['unselected', { type: 'candidate-pair', state: 'succeeded', nominated: true,
            bytesSent: 99, localCandidateId: 'unused', remoteCandidateId: 'remote' }],
        ['unused', { type: 'local-candidate', candidateType: 'relay' }],
        ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
        ['pair', { type: 'candidate-pair', id: 'pair', state: 'succeeded',
            localCandidateId: 'local', remoteCandidateId: 'remote' }],
        ['local', { type: 'local-candidate', candidateType: local, address: '192.0.2.4' }],
        ['remote', { type: 'remote-candidate', candidateType: remote, url: 'private.invalid' }]
    ]);
}

const copy = ['data', '1', 'tag', 'copy', 'id'];
const payload = new Uint8Array([1, 2, 3]);
const events: ChannelEvents = { async connected() {}, async message() {}, closed() {} };

test('a stalled discovery socket can recover without restarting an established RTC channel', async () => {
    const createSocket = () => Object.assign(new EventTarget(), {
        url: 'wss://example.org/', readyState: 1, close: mock(() => {})
    });
    const stalled = sockets.current = createSocket();
    const closed = mock(() => {});
    const active = await joined(stats(), { closed });
    const established = latest;
    jest.useFakeTimers();
    jest.advanceTimersByTime(30_000);
    const report = mock<DiscoveryReporter>(() => {});
    const { transport } = rtcTransport(undefined, undefined, undefined, report);
    const waiting = transport.open({ ...address, room: nonce() }, events);
    try {
        jest.advanceTimersByTime(4999);
        expect(stalled.close).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(stalled.close).toHaveBeenCalledTimes(1);
        const replacement = sockets.current = createSocket();
        jest.advanceTimersByTime(15_000);
        expect(report.mock.calls).toEqual([['silent', 1], ['refresh', 1], ['opened', 1]]);
        await latest.connection.setRemoteDescription({ type: 'offer', sdp: description().sdp });
        jest.advanceTimersByTime(360_000);
        expect(replacement.close).not.toHaveBeenCalled();
        expect(established.leave).not.toHaveBeenCalled();
        expect(closed).not.toHaveBeenCalled();
        await active.send(copy, payload);
        expect(established.sent).toHaveLength(1);
    } finally {
        await waiting.close();
        jest.useRealTimers();
        await active.close();
        sockets = {};
    }
});

test('new discovery rooms keep the healthy relay and its original number when another is throttled', async () => {
    const relays = ['wss://limited.example', 'wss://working.example'];
    const [limited, working] = relays.map(url => Object.assign(new EventTarget(), { url: url + '/', readyState: 1 }));
    sockets = { limited, working };
    const room = trystero.open({ ...address, relays }, events);
    try {
        expect(latest.config.relayConfig.urls).toEqual(relays);
        limited.dispatchEvent(new MessageEvent('message', { data: '["CLOSED","test","rate-limited: wait"]' }));
    } finally { await room.close(); }
    const report = mock<DiscoveryReporter>(() => {});
    const off = onBrowserDiscovery(report);
    const retry = trystero.open({ ...address, room: nonce(), relays }, events);
    try {
        expect(latest.config.relayConfig.urls).toEqual([relays[1]]);
        working.dispatchEvent(new MessageEvent('message', { data: '["OK","test",true,""]' }));
        expect(report).toHaveBeenCalledWith('accepted', 2);
    } finally { off(); await retry.close(); sockets = {}; }
});

test('browser discovery reports only relay ordinals on the default adapter and stops on unsubscribe', async () => {
    const socket = sockets.current = Object.assign(new EventTarget(), { url: 'wss://example.org/', readyState: 1 });
    const receive = (data: string) => socket.dispatchEvent(new MessageEvent('message', { data }));
    const report = mock<DiscoveryReporter>(() => {});
    const bad = onBrowserDiscovery(() => { throw Error('subscriber'); });
    const stop = onBrowserDiscovery(report);
    const browser = trystero.open({ ...address, relays: ['wss://other.example', ...address.relays] }, events);
    try {
        receive('["EOSE","private"]');
        expect(report.mock.calls).toEqual([['opened', 2], ['subscribed', 2]]);
        stop();
        receive('["OK","private",true,""]');
        expect(report).toHaveBeenCalledTimes(2);
    } finally { stop(); bad(); await browser.close(); }
    const unsubscribe = onBrowserDiscovery(report);
    const custom = rtcTransport().transport.open(address, events);
    try {
        receive('["CLOSED","private","test"]');
        expect(report).toHaveBeenCalledTimes(2);
    } finally { unsubscribe(); await custom.close(); sockets = {}; }
});

test('a reopened room waits for a fresh offer before reporting negotiation', async () => {
    const { transport } = rtcTransport();
    const offer = { type: 'offer', sdp: 'v=0\r\no=- 8123456789123456789 2 IN IP4 0.0.0.0\r\n' + description().sdp } as const;
    const initial = transport.open(address, events);
    try {
        await latest.connection.setRemoteDescription(offer);
        latest.connection.answer();
        await latest.connection.setRemoteDescription(offer);
        latest.connection.answer();
        latest.join();
        await Bun.sleep(0);
    } finally { await initial.close(); }

    const negotiating = mock(() => {});
    const next = transport.open(address, { ...events, negotiating });
    try {
        await expect(latest.connection.setRemoteDescription(offer)).rejects.toThrow('retired room offer');
        expect(negotiating).not.toHaveBeenCalled();
        await latest.connection.setRemoteDescription({ ...offer, sdp: offer.sdp.replace(' 2 IN', ' 3 IN') });
        await Bun.sleep(0);
        expect(negotiating).toHaveBeenCalledTimes(1);
    } finally { await next.close(); }
});

test('a lost local answer leaves the original offer available for a retry', async () => {
    const { transport } = rtcTransport();
    const offer = { type: 'offer', sdp: 'o=- 12345678 0 IN IP4 0.0.0.0\r\n' } as const;
    const initial = transport.open(address, events);
    try {
        await latest.connection.setRemoteDescription(offer);
        latest.connection.answer();
    } finally { await initial.close(); }
    const next = transport.open(address, events);
    try { await latest.connection.setRemoteDescription(offer); } finally { await next.close(); }
});

async function joined(report = stats(), overrides: Partial<ChannelEvents> = {}, turn?: TurnGrant, transport = trystero) {
    const channel = transport.open({ ...address, turn }, { ...events, ...overrides });
    latest.connection.getStats = async () => report;
    latest.join();
    await Bun.sleep(0);
    return channel;
}

test('live catalogs advertise once before hello and accept only the current peer’s matching version', async () => {
    const received: boolean[] = [];
    const order: string[] = [];
    const channel = trystero.open(address, {
        ...events, liveCatalog: true,
        async connected() { order.push('connected'); await channel.send(['hello', 'key', 'challenge']); },
        async message() { received.push(channel.liveCatalog === true); }
    });
    latest.connection.getStats = async () => stats();
    latest.live.send.mockImplementation(async version => { order.push(version); });
    try {
        latest.join();
        await Bun.sleep(0);
        expect(order).toEqual(['1', 'connected']);
        expect(latest.picker.send).not.toHaveBeenCalled();
        expect(latest.live.send.mock.calls[0][1].target).toBe('a');
        expect(latest.sent).toHaveLength(1);
        expect(channel.liveCatalog).toBe(false);
        expect(latest.admitFeature({ byteLength: 2 })).toBe(false);
        expect(latest.admitFeature({ byteLength: 1, metadata: copy })).toBe(false);
        expect(latest.admitFeature({ byteLength: 1, peerId: 'b' })).toBe(false);
        latest.feature('1', 'b');
        latest.feature('1', 'a', copy);
        latest.feature('2');
        latest.feature(1);
        latest.message(['hello', 'key', 'challenge']);
        expect(latest.admitFeature({ byteLength: 1 })).toBe(true);
        latest.feature('1');
        latest.message(['proof', 'signature']);
        await Bun.sleep(0);
        expect(received).toEqual([false, true]);
        expect(channel.liveCatalog).toBe(true);
        expect(channel.interactiveCatalog).toBe(false);
        expect(latest.admitFeature({ byteLength: 1 })).toBe(false);
    } finally { await channel.close(); }
    expect(channel.liveCatalog).toBe(false);
});

test('interactive catalogs advertise independently of Headless receipts', async () => {
    const channel = await joined(stats(), { interactiveCatalog: true });
    try {
        expect(latest.picker.send).toHaveBeenCalledTimes(1);
        expect(latest.picker.send.mock.calls[0][0]).toBe('1');
        expect(latest.picker.send.mock.calls[0][1].target).toBe('a');
        expect(latest.live.send).not.toHaveBeenCalled();
        latest.picker.message('1', 'b');
        latest.picker.message('2');
        await Bun.sleep(0);
        expect(channel.interactiveCatalog).toBe(false);
        latest.picker.message('1');
        await Bun.sleep(0);
        expect(channel.interactiveCatalog).toBe(true);
        expect(channel.liveCatalog).toBe(false);
    } finally { await channel.close(); }
    expect(channel.interactiveCatalog).toBe(false);
});

test('an unverified catalog path cannot announce support or begin its handshake', async () => {
    const connected = mock(async () => {});
    const channel = await joined(stats('host', 'relay'), { liveCatalog: true, connected });
    try {
        expect(connected).not.toHaveBeenCalled();
        expect(latest.live.send).not.toHaveBeenCalled();
        expect(latest.sent).toHaveLength(0);
        expect(channel.liveCatalog).toBe(false);
    } finally { await channel.close(); }
});

test('name support is separate from live catalog support and never broadcasts an actual name', async () => {
    const channel = await joined(stats(), { liveCatalog: true, deviceNames: true });
    try {
        expect(latest.names.send).toHaveBeenCalledTimes(1);
        expect(latest.names.send.mock.calls[0][0]).toBe('1');
        expect(latest.names.send.mock.calls[0][1].target).toBe('a');
        latest.feature('1');
        latest.names.message('1', 'b');
        latest.names.message('2');
        await Bun.sleep(0);
        expect(channel.liveCatalog).toBe(true);
        expect(channel.deviceNames).toBe(false);
        latest.names.message('1');
        await Bun.sleep(0);
        expect(channel.deviceNames).toBe(true);
        latest.connection.getStats = async () => stats('host', 'relay');
        await expect(channel.send(['data', '1', 'tag', 'device-name', 'Node'])).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
});

const independentFeatures = [
    'deviceVersions', 'componentVersions', 'ownerTransfer', 'offlineVaults', 'vaultReports', 'editorPolicies', 'revisionOrigin'
] as const;
test.each(independentFeatures)('%s announces just its own capability to the selected peer', async feature => {
    const channel = await joined(stats(), { [feature]: true });
    const announcement = latest[feature];
    const others = independentFeatures.filter(name => name !== feature);
    try {
        expect(announcement.send).toHaveBeenCalledTimes(1);
        expect(announcement.send.mock.calls[0][0]).toBe('1');
        expect(announcement.send.mock.calls[0][1].target).toBe('a');
        for (const other of others) expect(latest[other].send).not.toHaveBeenCalled();
        expect(latest.names.send).not.toHaveBeenCalled();
        announcement.message('1', 'b');
        announcement.message('1', 'a', copy);
        announcement.message('2');
        await Bun.sleep(0);
        expect(channel[feature]).toBe(false);
        announcement.message('1');
        await Bun.sleep(0);
        expect(channel[feature]).toBe(true);
        for (const other of others) expect(channel[other]).toBe(false);
        expect(channel.deviceNames).toBe(false);
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
    expect(channel[feature]).toBe(false);
});

test.each(['browser', 'headless'] as const)('offline vaults require a complementary peer for %s', async offlineRole => {
    const channel = await joined(stats(), { offlineVaults: true, offlineRole });
    const local = offlineRole === 'browser' ? 'B' : 'H';
    const remote = offlineRole === 'browser' ? 'H' : 'B';
    try {
        expect(latest.offlineVaults.send.mock.calls[0][0]).toBe(local);
        latest.offlineVaults.message(local);
        latest.offlineVaults.message(remote, 'b');
        await Bun.sleep(0);
        expect(channel.offlineVaults).toBe(false);
        latest.offlineVaults.message(remote);
        await Bun.sleep(0);
        expect(channel.offlineVaults).toBe(true);
        expect(channel.ownerTransfer).toBe(false);
    } finally { await channel.close(); }
    expect(channel.offlineVaults).toBe(false);
});

test('a pending ping never delays delivery or writes and does not imply live catalog support', async () => {
    const message = mock(async () => {});
    const channel = await joined(stats(), { message });
    const reply = Promise.withResolvers<number>();
    latest.ping.mockImplementation(() => reply.promise);
    try {
        const pending = channel.ping!();
        await Bun.sleep(0);
        expect(latest.ping).toHaveBeenCalledWith('a');
        expect(latest.live.send).not.toHaveBeenCalled();
        latest.message(copy);
        await channel.send(copy);
        await Bun.sleep(0);
        expect(message).toHaveBeenCalledTimes(1);
        expect(latest.sent).toHaveLength(1);
        reply.resolve(23);
        expect(await pending).toBe(23);
        expect(channel.liveCatalog).toBe(false);
        latest.connection.getStats = async () => stats('host', 'relay');
        await expect(channel.ping!()).rejects.toThrow('direct route');
        expect(latest.ping).toHaveBeenCalledTimes(1);
    } finally { reply.resolve(23); await channel.close(); }
});

test('a pong from a replaced connection cannot confirm the current peer is online', async () => {
    const channel = await joined();
    latest.ping.mockImplementation(async () => {
        latest.peer.connection = new TestPeer();
        return 5;
    });
    try {
        await expect(channel.ping!()).rejects.toThrow('closed');
    } finally { await channel.close(); }
});

test('a pong is discarded if the route becomes unverified during the round trip', async () => {
    const channel = await joined();
    latest.ping.mockImplementation(async () => {
        latest.connection.getStats = async () => stats('relay', 'relay');
        return 5;
    });
    try {
        await expect(channel.ping!()).rejects.toThrow('direct route');
    } finally { await channel.close(); }
});

test('the handshake and pairing confirmations still work when stats fail, but catalog metadata is guarded', async () => {
    const received: unknown[] = [];
    const channel = trystero.open(address, { ...events, async message(data) { received.push(data); } });
    latest.connection.getStats = async () => { throw Error('private error'); };
    latest.join();
    await Bun.sleep(0);
    try {
        const frames = [['hello', 'key', 'challenge'], ['proof', 'signature'], ['data', '1', 'tag', 'approve', 'a'],
            ['data', '2', 'tag', 'join', 'b'], ['data', '3', 'tag', 'saved']];
        for (const frame of frames) {
            await channel.send(frame);
            latest.message(frame);
        }
        await Bun.sleep(0);
        expect(received).toEqual(frames);
        expect(rtcDiagnostics.snapshot().route).toBe('unknown');
        await expect(channel.send(['data', '4', 'tag', 'offer', 'id', 'Synthetic'])).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(frames.length);
        expect(rtcDiagnostics.snapshot().failure).toBe('unverified');
    } finally { await channel.close(); }
});

test('a fresh check of both selected candidates gates every send, even bytes on a pairing frame', async () => {
    for (const [local, remote] of [['relay', 'host'], ['srflx', 'relay'], ['host', 'private.invalid']]) {
        const channel = await joined();
        try {
            await channel.send(copy, payload);
            latest.connection.getStats = async () => stats(local, remote);
            await expect(channel.send(['proof', 'signature'], payload)).rejects.toThrow('direct route');
            expect(latest.sent).toHaveLength(1);
            expect(rtcDiagnostics.snapshot().failure).toBe(remote === 'private.invalid' ? 'unverified' : 'relay');
        } finally { await channel.close(); }
    }
});

test('Firefox selected pairs and the WebKit ICE transport provide explicit fallback evidence', async () => {
    const report = stats();
    report.delete('transport');
    report.get('pair')!.selected = true;
    const channel = await joined(report);
    try {
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', local: 'host', remote: 'prflx' });
        await channel.send(copy, payload);
        const live = { local: { type: 'srflx' }, remote: { type: 'prflx' } };
        Object.assign(latest.ice, { getSelectedCandidatePair: () => live });
        report.clear();
        await channel.send(copy, payload);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', local: 'srflx', remote: 'prflx' });
        // A peer-reflexive candidate can have a different subtype in stats.
        latest.connection.getStats = async () => stats('srflx', 'srflx');
        await channel.send(copy, payload);
        live.remote.type = 'relay';
        await expect(channel.send(copy, payload)).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(3);
    } finally { await channel.close(); }
});

test('a Chromium connectivity recheck needs independent confirmation from the live selected pair', async () => {
    const report = stats();
    report.get('pair')!.state = 'in-progress';
    const channel = await joined(report);
    try {
        expect(rtcDiagnostics.snapshot().route).toBe('unknown');
        Object.assign(latest.ice, { getSelectedCandidatePair: () => ({ local: { type: 'host' }, remote: { type: 'host' } }) });
        await channel.send(copy, payload);
        report.get('remote')!.candidateType = 'relay';
        await expect(channel.send(copy, payload)).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(1);
    } finally { await channel.close(); }
});

test('nomination, ambiguous selections, wrong candidate roles and incomplete stats never grant access', async () => {
    for (const mutate of [
        (s: ReturnType<typeof stats>) => s.delete('transport'),
        (s: ReturnType<typeof stats>) => s.set('other', { type: 'transport', selectedCandidatePairId: 'unselected' }),
        (s: ReturnType<typeof stats>) => s.delete('remote'),
        (s: ReturnType<typeof stats>) => s.delete('pair'),
        (s: ReturnType<typeof stats>) => { s.get('pair')!.state = 'failed'; },
        (s: ReturnType<typeof stats>) => { s.get('local')!.type = 'remote-candidate'; }
    ]) {
        const report = stats();
        mutate(report);
        const channel = await joined(report);
        try {
            expect(rtcDiagnostics.snapshot().route).toBe('unknown');
            expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
        } finally { await channel.close(); }
    }
});

test('incoming payloads are checked at admission and again before delivery', async () => {
    const received: unknown[] = [];
    const channel = await joined(stats(), { async message(frame) { received.push(frame); } });
    try {
        expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(true);
        latest.connection.getStats = async () => stats('host', 'relay');
        latest.message(payload, copy);
        await Bun.sleep(0);
        expect(received).toEqual([]);
        expect(rtcDiagnostics.snapshot().failure).toBe('relay');
    } finally { await channel.close(); }
});

test('ICE changes invalidate pending samples', async () => {
    const channel = await joined();
    try {
        let finish!: (report: RTCStatsReport) => void;
        latest.connection.getStats = () => new Promise(resolve => { finish = resolve; });
        const pending = channel.send(copy, payload);
        latest.connection.getStats = async () => stats('relay');
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        finish(stats());
        await expect(pending).rejects.toThrow('direct route');
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
});

test('a direct pair replaced while reading stats gets a fresh check and a single dispatch', async () => {
    const channel = await joined();
    try {
        const old = Promise.withResolvers<RTCStatsReport>();
        latest.connection.getStats = () => old.promise;
        const pending = channel.send(copy, payload);
        latest.connection.getStats = async () => stats('srflx', 'srflx');
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        old.resolve(stats());
        await pending;
        expect(latest.sent).toHaveLength(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', remote: 'srflx' });
    } finally { await channel.close(); }
});

test.each(['direct', 'relay', 'closed', 'timeout', 'guarded hello'])('protected dispatch waits for ICE selection: %s', async scenario => {
    jest.useFakeTimers();
    const channel = trystero.open(address, events);
    try {
        Object.assign(latest.ice, { state: 'connected' });
        latest.connection.getStats = async () => stats();
        latest.join();
        await Promise.resolve();
        await channel.send(['hello', 'key', 'challenge']);
        const authorize = mock(async () => {});
        const pending = scenario === 'guarded hello'
            ? channel.send(['hello', 'key', 'challenge'], undefined, authorize)
            : channel.send(copy, payload, authorize);
        for (let i = 0; i < 12; i++) await Promise.resolve();
        expect(latest.sent).toHaveLength(1);
        expect(authorize).not.toHaveBeenCalled();
        if (scenario === 'closed') await channel.close();
        else if (scenario === 'timeout') jest.advanceTimersByTime(260);
        else {
            latest.connection.getStats = async () => stats('host', scenario === 'relay' ? 'relay' : 'host');
            latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        }
        if (scenario === 'direct' || scenario === 'timeout' || scenario === 'guarded hello') {
            await pending;
            expect(authorize).toHaveBeenCalledTimes(1);
            expect(latest.sent).toHaveLength(2);
        } else {
            await expect(pending).rejects.toThrow('direct route');
            expect(authorize).not.toHaveBeenCalled();
            expect(latest.sent).toHaveLength(1);
        }
    } finally { await channel.close(); jest.useRealTimers(); }
});

test.each(['direct', 'revoked', 'relay', 'churn'])('route changes during storage admission: %s', async scenario => {
    const channel = await joined();
    try {
        let checks = 0;
        const pending = channel.send(copy, payload, async () => {
            checks++;
            if (checks === 1 || scenario === 'churn') {
                latest.connection.getStats = async () => stats('host', scenario === 'relay' ? 'relay' : 'host');
                latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
            } else if (scenario === 'revoked') throw Error('grant revoked');
        });
        if (scenario === 'direct') await pending;
        else await expect(pending).rejects.toThrow(scenario === 'revoked' ? 'grant revoked' : 'direct route');
        expect(checks).toBe(scenario === 'relay' ? 1 : scenario === 'churn' ? 3 : 2);
        expect(latest.sent).toHaveLength(scenario === 'direct' ? 1 : 0);
    } finally { await channel.close(); }
});

test.each(['selectedcandidatepairchange', 'iceconnectionstatechange'])('%s aborts a chunked send immediately', async event => {
    const closed = mock(() => {});
    const channel = await joined(stats(), { closed });
    try {
        const started = Promise.withResolvers<AbortSignal>();
        latest.action.send = async (_, { signal }) => {
            if (!signal) throw Error('missing cancellation signal');
            started.resolve(signal);
            return new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted'))));
        };
        const pending = channel.send(copy, payload);
        const signal = await started.promise;
        expect(signal.aborted).toBe(false);
        const disconnected = event === 'iceconnectionstatechange';
        if (disconnected) latest.connection.iceConnectionState = 'disconnected';
        (disconnected ? latest.connection : latest.ice).dispatchEvent(new Event(event));
        expect(signal.aborted).toBe(true);
        await expect(pending).rejects.toThrow('aborted');
        expect(closed).toHaveBeenCalledTimes(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({
            route: 'idle', failure: disconnected ? 'interrupted' : 'unverified'
        });
    } finally { await channel.close(); }
});

test('diagnostics aggregate joined paths, scope discovery and expose only redacted fields', async () => {
    const seen: string[] = [];
    const off = rtcDiagnostics.subscribe(() => seen.push(JSON.stringify(rtcDiagnostics.snapshot())));
    sockets = { other: { url: 'wss://private.invalid/', readyState: 1 } };
    const first = await joined();
    const standby = trystero.open(address, events, 'passive');
    try {
        expect(rtcDiagnostics.snapshot()).toEqual({ webrtc: true, discovery: 'connecting',
            route: 'direct', local: 'host', remote: 'prflx', failure: null, relayAllowed: false, hasUnverifiedPath: false });
        sockets.current = { url: 'wss://example.org/', readyState: 1 };
        latest.join();
        await Bun.sleep(0);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ discovery: 'online', route: 'unknown' });
        latest.connection.getStats = async () => stats('relay', 'private.invalid');
        latest.connection.dispatchEvent(new Event('iceconnectionstatechange'));
        await Bun.sleep(0);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'relay', local: 'unknown', remote: 'unknown' });
        expect(seen.join('')).not.toMatch(/private|example|192\.0|fingerprint|secret|room|peerId/);
        await standby.close();
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        off();
        const count = seen.length;
        await first.close();
        expect(seen).toHaveLength(count);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', discovery: 'idle' });
    } finally { off(); await standby.close(); await first.close(); sockets = {}; }
});

test('polling detects a silent switch, drops stale samples and stops when the room closes', async () => {
    jest.useFakeTimers();
    const flush = async () => { for (let n = 0; n < 12; n++) await Promise.resolve(); };
    const channel = trystero.open(address, events);
    try {
        let finish!: (report: RTCStatsReport) => void;
        latest.connection.getStats = () => new Promise(resolve => { finish = resolve; });
        latest.join();
        await flush();
        let calls = 0;
        latest.connection.getStats = async () => { calls++; return stats(); };
        await channel.send(copy, payload);
        finish(stats('relay'));
        await flush();
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        expect(channel.connectionPath).toBe('direct');
        expect(calls).toBe(1);
        latest.connection.getStats = async () => { calls++; return stats('host', 'relay'); };
        jest.advanceTimersByTime(2100);
        await flush();
        expect(rtcDiagnostics.snapshot().route).toBe('relay');
        expect(channel.connectionPath).toBeUndefined();
        await channel.close();
        const count = calls;
        latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
        latest.connection.dispatchEvent(new Event('connectionstatechange'));
        jest.advanceTimersByTime(5000);
        await flush();
        expect(calls).toBe(count);
        expect(rtcDiagnostics.snapshot().route).toBe('idle');
    } finally { await channel.close(); jest.useRealTimers(); }
});

test('a hanging stats call cannot stall pairing or authorize vault data and close cancels pending checks', async () => {
    jest.useFakeTimers();
    try {
        for (const cancel of [false, true]) {
            const channel = trystero.open(address, events);
            latest.connection.getStats = () => new Promise(() => {});
            latest.join();
            await Promise.resolve();
            await channel.send(['hello', 'key', 'challenge']);
            const pending = channel.send(copy, payload);
            if (cancel) await channel.close();
            else jest.advanceTimersByTime(1600);
            await expect(pending).rejects.toThrow('direct route');
            expect(latest.sent).toHaveLength(1);
            expect(rtcDiagnostics.snapshot().failure).toBe(cancel ? null : 'unverified');
            await channel.close();
        }
    } finally { jest.useRealTimers(); }
});

test('the room cannot replace the bound connection while a direct route check is outstanding', async () => {
    const channel = await joined();
    try {
        const pending = channel.send(copy, payload);
        latest.peer.connection = Object.assign(new TestPeer(), latest.connection);
        await expect(pending).rejects.toThrow('closed');
        expect(latest.sent).toHaveLength(0);
        expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
    } finally { await channel.close(); }
});

test('a disconnect drops the binding exactly once and leaves recovery to a new authenticated session', async () => {
    const closed = mock(() => {});
    const channel = await joined(stats(), { closed });
    const pc = Object.assign(latest.connection, { iceConnectionState: 'disconnected' });
    for (let i = 0; i < 2; i++) pc.dispatchEvent(new Event('iceconnectionstatechange'));
    expect(closed).toHaveBeenCalledTimes(1);
    expect(pc.closed).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledWith(expect.any(ChannelInterrupted));
    expect(rtcDiagnostics.snapshot().failure).toBe('interrupted');
    pc.iceConnectionState = 'connected';
    await expect(channel.send(copy, payload)).rejects.toThrow();
    expect(latest.sent).toHaveLength(0);
    await channel.close();
});

test.each(['connectionstatechange', 'statechange'])('%s alone invalidates a disconnected idle channel', async event => {
    for (const turn of [undefined, grant()]) {
        const closed = mock(() => {});
        const channel = await joined(turn ? stats('relay', 'relay') : stats(), { closed }, turn);
        try {
            const pc = latest.connection;
            pc.iceConnectionState = 'connected';
            const change = (state: 'disconnected' | 'connected') => {
                if (event === 'connectionstatechange') {
                    pc.connectionState = state;
                    pc.dispatchEvent(new Event(event));
                } else {
                    Object.assign(latest.ice, { state }).dispatchEvent(new Event(event));
                }
            };
            change('disconnected');
            expect(closed).toHaveBeenCalledTimes(1);
            expect(pc.closed).toHaveBeenCalledTimes(1);
            expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', failure: 'interrupted' });
            change('connected');
            await expect(channel.send(copy, payload)).rejects.toThrow('closed');
            expect(latest.sent).toHaveLength(0);
            expect(closed).toHaveBeenCalledTimes(1);
        } finally { await channel.close(); turn?.revoke(); }
    }
});

test('a disconnect before the queued join prevents the handshake', async () => {
    const closed = mock(() => {});
    const connected = mock(async () => {});
    const channel = trystero.open(address, { ...events, connected, closed });
    try {
        latest.join();
        latest.connection.connectionState = 'disconnected';
        await Promise.resolve();
        expect(connected).not.toHaveBeenCalled();
        expect(closed).toHaveBeenCalledTimes(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', failure: 'interrupted' });
    } finally { await channel.close(); }
});

test('checking can recover but polling catches a silent transport failure', async () => {
    jest.useFakeTimers();
    const closed = mock(() => {});
    const channel = trystero.open(address, { ...events, closed });
    try {
        latest.connection.getStats = async () => stats();
        latest.join();
        await Promise.resolve();
        latest.connection.iceConnectionState = 'checking';
        latest.connection.dispatchEvent(new Event('iceconnectionstatechange'));
        expect(rtcDiagnostics.snapshot().route).toBe('unknown');
        latest.connection.iceConnectionState = 'completed';
        latest.connection.dispatchEvent(new Event('iceconnectionstatechange'));
        await channel.send(copy, payload);
        expect(latest.sent).toHaveLength(1);
        expect(closed).not.toHaveBeenCalled();
        Object.assign(latest.ice, { state: 'failed' });
        jest.advanceTimersByTime(2000);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', failure: 'interrupted' });
    } finally { await channel.close(); jest.useRealTimers(); }
});

test('a changed channel binding cannot authorize new writes', async () => {
    const channel = await joined();
    latest.connection.remoteDescription = description();
    await expect(channel.send(copy, payload)).rejects.toThrow();
    expect(latest.sent).toHaveLength(0);
    await channel.close();
});

test.each(['iceconnectionstatechange', 'connectionstatechange'])(
    'a direct responder can publish its answer before early %s tears it down', async type => {
        jest.useFakeTimers();
        const channel = trystero.open(address, events);
        try {
            const peer = latest.connection;
            Reflect.set(peer, 'localDescription', null);
            await peer.setRemoteDescription({ type: 'offer', sdp: description().sdp });
            const failure = mock(() => {});
            peer.addEventListener('iceconnectionstatechange', failure);
            peer.addEventListener('connectionstatechange', failure);
            const applying = peer.setLocalDescription();
            peer.iceConnectionState = 'failed';
            peer.dispatchEvent(new Event(type));
            await applying;
            jest.advanceTimersByTime(200);
            peer.dispatchEvent(new Event(type === 'connectionstatechange' ? 'iceconnectionstatechange' : 'connectionstatechange'));
            expect(failure).not.toHaveBeenCalled();
            expect(peer.closed).not.toHaveBeenCalled();
            jest.advanceTimersByTime(301);
            expect(failure).toHaveBeenCalledTimes(1);
            expect(peer.closed).toHaveBeenCalledTimes(1);
        } finally { await channel.close(); jest.useRealTimers(); }
    });

test.each(['teardown', 'connected', 'turn'])('early answer handling respects %s', async mode => {
    jest.useFakeTimers();
    const turn = mode === 'turn' ? grant() : undefined;
    const channel = trystero.open({ ...address, turn }, events);
    try {
        const peer = latest.connection;
        Reflect.set(peer, 'localDescription', null);
        await peer.setRemoteDescription({ type: 'offer', sdp: description().sdp });
        await peer.setLocalDescription();
        if (mode === 'connected') {
            peer.iceConnectionState = 'connected';
            peer.dispatchEvent(new Event('iceconnectionstatechange'));
        }
        const failure = mock(() => {});
        peer.addEventListener('iceconnectionstatechange', failure);
        peer.iceConnectionState = 'failed';
        peer.dispatchEvent(new Event('iceconnectionstatechange'));
        if (mode === 'teardown') await channel.close();
        expect(peer.closed).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1000);
        expect(failure).toHaveBeenCalledTimes(mode === 'teardown' ? 0 : 1);
        expect(peer.closed).toHaveBeenCalledTimes(1);
    } finally { turn?.revoke(); await channel.close(); jest.useRealTimers(); }
});

test('failed offers close once and room teardown drains every remaining peer', async () => {
    for (const turn of [undefined, grant()]) {
        const channel = trystero.open({ ...address, turn }, events);
        try {
            const { rtcPolyfill: Peer, rtcConfig } = latest.config;
            for (let i = 0; i < 3; i++) {
                const pc = Object.assign(new Peer(rtcConfig), { iceConnectionState: 'failed' });
                pc.dispatchEvent(new Event('iceconnectionstatechange'));
                expect(pc.closed).toHaveBeenCalledTimes(1);
                pc.close();
                expect(pc.closed).toHaveBeenCalledTimes(1);
            }
            await channel.close();
            expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        } finally { turn?.revoke(); await channel.close(); }
    }
});

test('an explicit lack of a selected pair overrides stale stats for direct and TURN paths', async () => {
    for (const turn of [undefined, grant()]) {
        try {
            const message = mock(async () => {});
            for (const operation of ['admission', 'send', 'delivery']) {
                const channel = await joined(turn ? stats('relay', 'relay') : stats(), { message }, turn);
                Object.assign(latest.ice, { getSelectedCandidatePair: () => null });
                if (operation === 'send') await expect(channel.send(copy, payload)).rejects.toThrow();
                if (operation === 'admission') expect(await latest.receive({ byteLength: 3, metadata: copy })).toBe(false);
                if (operation === 'delivery') latest.message(payload, copy);
                await Bun.sleep(0);
                expect(latest.sent).toHaveLength(0);
                expect(message).not.toHaveBeenCalled();
                await channel.close();
            }
        } finally { turn?.revoke(); }
    }
});

test('both locally and remotely created channels reject the next chunk after wall-clock expiry', async () => {
    for (const incoming of [false, true]) {
        const turn = grant();
        const channel = await joined(stats('relay', 'relay'), {}, turn);
        const pc = latest.connection;
        const data = incoming ? { send: pc.write } : pc.createDataChannel();
        if (incoming) pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel: data }));
        data.send();
        expect(pc.write).toHaveBeenCalledTimes(1);
        const clock = jest.spyOn(Date, 'now').mockReturnValue(turn.expiresAt);
        try {
            expect(() => data.send()).toThrow('inactive TURN grant');
            expect(pc.write).toHaveBeenCalledTimes(1);
            expect(pc.closed).toHaveBeenCalledTimes(1);
        } finally { clock.mockRestore(); turn.revoke(); await channel.close(); }
    }
});

function grant(kind: TurnKind = 'self-hosted', url = 'turn:private.invalid:3478?transport=udp') {
    return createTurnGrant({
        kind, url, username: Math.floor(Date.now() / 1000 + 60) + ':synthetic',
        credential: btoa('abcdefghijklmnopqrst')
    });
}

test('a hosted relay requires a verified local relay candidate, including during pairing', async () => {
    const turn = createTurnGrant({
        kind: 'keewebx', url: 'turns:relay.example:443?transport=tcp', expiresAt: Date.now() + 60_000,
        username: 'synthetic-username', credential: 'synthetic-credential'
    });
    const onRelay = mock(() => {});
    const { transport } = rtcTransport(globalThis.RTCPeerConnection, onRelay);
    try {
        for (const report of [stats(), stats('host', 'relay'), stats('relay', 'missing')]) {
            const channel = await joined(report, {}, turn, transport);
            try {
                expect(latest.config.rtcConfig.iceTransportPolicy).toBe('relay');
                expect(channel.connectionPath).toBeUndefined();
                await expect(channel.send(['hello', 'key', 'challenge'])).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(0);
            } finally { await channel.close(); }
        }
        const rejected = await joined(stats('host', 'relay'), {}, turn, transport);
        try {
            expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(false);
        } finally { await rejected.close(); }
        expect(onRelay).not.toHaveBeenCalled();

        for (const remote of ['prflx', 'relay']) {
            onRelay.mockClear();
            const channel = await joined(stats('relay', remote), {}, turn, transport);
            try {
                const send = latest.action.send;
                latest.action.send = async () => { throw Error('write failed'); };
                await expect(channel.send(copy, payload)).rejects.toThrow('write failed');
                expect(onRelay).not.toHaveBeenCalled();
                latest.action.send = send;
                await channel.send(copy, payload);
                await channel.send(copy, payload);
                expect(onRelay).toHaveBeenCalledTimes(1);
                expect(onRelay).toHaveBeenCalledWith();
                latest.connection.getStats = async () => stats('host', 'relay');
                await expect(channel.send(copy, payload)).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(2);
            } finally { await channel.close(); }
        }
    } finally { turn.revoke(); }
});

test('browser route observers receive only established paths from the default adapter', async () => {
    const turn = createTurnGrant({
        kind: 'keewebx', url: 'turns:relay.example:443?transport=tcp', expiresAt: Date.now() + 60_000,
        username: 'synthetic-username', credential: 'synthetic-credential'
    });
    const report = mock((_route: 'relay' | 'direct') => {});
    const bad = onBrowserRoute(() => { throw Error('subscriber'); });
    const stop = onBrowserRoute(report);
    async function send(transport = trystero, grant?: TurnGrant) {
        const channel = await joined(grant ? stats('relay') : stats(), {}, grant, transport);
        try {
            await channel.send(copy, payload);
            await channel.send(copy, payload);
        } finally { await channel.close(); }
    }
    try {
        await send(rtcTransport().transport);
        expect(report).not.toHaveBeenCalled();
        await send();
        await send(trystero, turn);
        expect(report.mock.calls).toEqual([['direct'], ['relay']]);
        stop();
        await send();
        expect(report).toHaveBeenCalledTimes(2);
    } finally { stop(); bad(); turn.revoke(); }
});

test('direct path reporting waits for the first successful guarded send and cannot disrupt delivery', async () => {
    const onDirect = mock(() => { throw Error('Diagnostic listener unavailable'); });
    const { transport } = rtcTransport(globalThis.RTCPeerConnection, undefined, onDirect);
    const channel = await joined(stats(), {}, undefined, transport);
    try {
        await channel.send(['hello', 'key', 'challenge']);
        const send = latest.action.send;
        latest.action.send = async () => { throw Error('write failed'); };
        await expect(channel.send(copy, payload)).rejects.toThrow('write failed');
        expect(onDirect).not.toHaveBeenCalled();
        latest.action.send = send;
        await channel.send(copy, payload);
        await channel.send(copy, payload);
        expect(onDirect).toHaveBeenCalledTimes(1);
        expect(onDirect).toHaveBeenCalledWith();
    } finally { await channel.close(); }
});

test('direct and custom relay traffic never reports use of the hosted relay', async () => {
    const onRelay = mock(() => {});
    const { transport } = rtcTransport(globalThis.RTCPeerConnection, onRelay);
    for (const turn of [undefined, grant(), grant('third-party')]) {
        const channel = await joined(turn ? stats('relay', 'relay') : stats(), {}, turn, transport);
        try {
            await channel.send(copy, payload);
            expect(onRelay).not.toHaveBeenCalled();
        } finally { await channel.close(); turn?.revoke(); }
    }
});

test('both custom TURN grant kinds add one server and allow direct or fully identified relayed paths', async () => {
    const seen: string[] = [];
    const off = rtcDiagnostics.subscribe(value => seen.push(JSON.stringify(value)));
    try {
        for (const kind of ['self-hosted', 'third-party'] as const) {
            const turn = grant(kind, kind === 'third-party' ? 'turns:private.invalid:443?transport=tcp' : undefined);
            const channel = await joined(stats(), {}, turn);
            try {
                const servers = latest.config.rtcConfig.iceServers!;
                expect(latest.config.trickleIce).toBe(false);
                expect(servers).toHaveLength(2);
                expect(servers[0]).toEqual({ urls: address.stun[0] });
                expect(servers[1].urls).toBe(turn.url);
                expect(servers[1].username?.endsWith(':synthetic')).toBe(true);
                expect(servers[1].credential === btoa('abcdefghijklmnopqrst')).toBe(true);
                expect(latest.config.rtcConfig.iceTransportPolicy).toBeUndefined();
                expect(rtcDiagnostics.snapshot().relayAllowed).toBe(false);
                expect(channel.connectionPath).toBe('direct');
                await channel.send(copy, payload);
                for (const [local, remote] of [['host', 'relay'], ['relay', 'srflx'], ['relay', 'relay']]) {
                    latest.connection.getStats = async () => stats(local, remote);
                    latest.ice.dispatchEvent(new Event('selectedcandidatepairchange'));
                    expect(channel.connectionPath).toBeUndefined();
                    await channel.send(copy, payload);
                    expect(channel.connectionPath).toBe('relay');
                    expect(await latest.receive({ byteLength: payload.length, metadata: copy })).toBe(true);
                    expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'relay', local, remote, relayAllowed: true });
                }
                latest.connection.getStats = async () => stats();
                await channel.send(copy, payload);
                expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'direct', relayAllowed: false });
                expect(channel.connectionPath).toBe('direct');
                expect(latest.sent).toHaveLength(5);
            } finally { await channel.close(); turn.revoke(); }
        }
        expect(seen.join('')).not.toMatch(/private|synthetic|credential|YWJj|turn:|192\.0/);
    } finally { off(); }
});

test('a selected local TURN URL must agree with the grant when the browser reports one', async () => {
    const turn = grant();
    try {
        const report = stats('relay', 'host');
        const local = report.get('local')!;
        local.url = 'turn:PRIVATE.invalid?transport=udp';
        const channel = await joined(report, {}, turn);
        try {
            await channel.send(copy, payload);
            expect(latest.sent).toHaveLength(1);
        } finally { await channel.close(); }
        for (const url of ['turn:other.invalid:3478?transport=udp', 'turn:private.invalid:3478?transport=tcp',
            'turn:private.invalid:3480?transport=udp', 'invalid']) {
            local.url = url;
            const blocked = await joined(report, {}, turn);
            try {
                Object.assign(latest.ice, {
                    getSelectedCandidatePair: () => ({ local: { type: 'relay' }, remote: { type: 'host' } })
                });
                await expect(blocked.send(copy, payload)).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(0);
                expect(rtcDiagnostics.snapshot()).toMatchObject({ relayAllowed: false, failure: 'unverified' });
            } finally { await blocked.close(); }
        }
    } finally { turn.revoke(); }
});

test('consent does not authorize partial, missing or contradictory candidate pairs', async () => {
    const turn = grant();
    try {
        for (const [local, remote] of [['relay', 'missing'], ['missing', 'relay'], ['missing', 'host'], ['host', 'relay']]) {
            const channel = await joined(stats(local, remote), {}, turn);
            try {
                if (local === 'host') Object.assign(latest.ice, {
                    getSelectedCandidatePair: () => ({ local: { type: 'relay' }, remote: { type: 'host' } })
                });
                await expect(channel.send(copy, payload)).rejects.toThrow('verified route');
                expect(latest.sent).toHaveLength(0);
                expect(rtcDiagnostics.snapshot()).toMatchObject({ relayAllowed: false, failure: 'unverified' });
            } finally { await channel.close(); }
        }
        const channel = await joined(new Map(), {}, turn);
        await expect(channel.send(['hello', 'key', 'challenge'])).rejects.toThrow('verified route');
        expect(latest.sent).toHaveLength(0);
        await channel.close();
    } finally { turn.revoke(); }
});

test('diagnostics distinguish concurrent direct and authorized TURN paths from permission alone', async () => {
    const turn = grant();
    const direct = await joined(stats('host', 'host'), {}, turn);
    try {
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        const relayed = await joined(stats('relay', 'host'), {}, turn);
        try {
            expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'mixed', relayAllowed: true, hasUnverifiedPath: false });
            const pending = await joined(new Map(), {}, turn);
            try {
                expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'mixed', relayAllowed: true, hasUnverifiedPath: true });
                expect(direct.connectionPath).toBe('direct');
                expect(relayed.connectionPath).toBe('relay');
                expect(pending.connectionPath).toBeUndefined();
            } finally { await pending.close(); }
            expect(rtcDiagnostics.snapshot().hasUnverifiedPath).toBe(false);
        } finally { await relayed.close(); }
        expect(relayed.connectionPath).toBeUndefined();
        expect(direct.connectionPath).toBe('direct');
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
    } finally { turn.revoke(); await direct.close(); }
});

test('a grant cannot authorize another room and mixed relay diagnostics stay conservative', async () => {
    const turn = grant();
    const first = await joined(stats('host', 'relay'), {}, turn);
    const other = await joined(stats('host', 'relay'));
    try {
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'relay', relayAllowed: false });
        await expect(other.send(copy, payload)).rejects.toThrow('direct route');
        expect(rtcDiagnostics.snapshot().relayAllowed).toBe(true);
        await first.send(copy, payload);
        turn.revoke();
        expect(first.connectionPath).toBeUndefined();
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', relayAllowed: false });
    } finally { turn.revoke(); await first.close(); await other.close(); }
});

test('a room accepts only the configured STUN addresses without credentials', async () => {
    const channel = trystero.open(address, events);
    const { connection, config } = latest;
    try {
        connection.setConfiguration({ iceServers: [{ urls: [address.stun[0]], username: '', credential: '' }] });
        for (const server of [
            { urls: 'stun:other.invalid' },
            { urls: [address.stun[0], 'stun:other.invalid'] },
            { urls: address.stun[0], username: 'unexpected' },
            { urls: address.stun[0], credential: 'unexpected' }
        ]) {
            expect(() => connection.setConfiguration({ iceServers: [server] })).toThrow();
            expect(() => new config.rtcPolyfill({ iceServers: [server] })).toThrow();
        }
        expect(connection.closed).not.toHaveBeenCalled();
    } finally { await channel.close(); }
});

test('a missing, substituted or extra TURN endpoint or stale credentials block even a direct pair', async () => {
    const turn = grant();
    try {
        for (const change of ['none', 'missing', 'extra', 'replacement', 'credentials', 'unreadable']) {
            const channel = await joined(stats(), {}, change === 'none' ? undefined : turn);
            const original = latest.config.rtcConfig.iceServers!.at(-1)!;
            const other = 'turns:other.invalid:443?transport=tcp';
            latest.connection.getConfiguration = () => {
                if (change === 'unreadable') throw Error('private');
                const urls = change === 'extra' ? [turn.url, other] : change === 'credentials' ? turn.url : other;
                return { iceServers: change === 'missing' ? [] : [{ ...original, urls,
                    credential: change === 'credentials' ? 'stale' : original.credential }] };
            };
            await expect(channel.send(['hello', 'key', 'challenge'])).rejects.toThrow();
            expect(latest.sent).toHaveLength(0);
            expect(latest.connection.closed).toHaveBeenCalledTimes(1);
            expect(latest.leave).toHaveBeenCalledTimes(1);
            await channel.close();
        }
    } finally { turn.revoke(); }
});

test('a deferred payload checks its storage grant after route selection before vendor dispatch', async () => {
    const channel = await joined(stats());
    try {
        let selected = false;
        latest.connection.getStats = async () => {
            selected = true;
            return stats();
        };
        await expect(channel.send(copy, payload, async () => {
            expect(selected).toBe(true);
            throw Error('grant revoked');
        })).rejects.toThrow('grant revoked');
        expect(latest.sent).toHaveLength(0);
    } finally { await channel.close(); }
});

test('a route cannot exchange grants during a read or change ICE servers while stats are pending', async () => {
    const turn = grant();
    const replacement = grant('third-party');
    try {
        const route = { ...address, turn };
        const message = mock(async () => {});
        const channel = trystero.open(route, { ...events, message });
        latest.connection.getStats = async () => stats('relay', 'relay');
        latest.join();
        await Bun.sleep(0);
        route.turn = replacement;
        latest.message(payload, copy);
        await Bun.sleep(0);
        expect(message).not.toHaveBeenCalled();
        expect(latest.leave).toHaveBeenCalledTimes(1);
        await channel.close();

        const second = await joined(stats(), {}, turn);
        const pending = second.send(copy, payload);
        latest.connection.getConfiguration = () => ({ iceServers: [] });
        await expect(pending).rejects.toThrow();
        expect(latest.sent).toHaveLength(0);
        expect(latest.leave).toHaveBeenCalledTimes(1);
        await second.close();
    } finally { turn.revoke(); replacement.revoke(); }
});

test('revocation synchronously closes outstanding offers and rejects vendor ICE overrides', async () => {
    const turn = grant();
    const channel = trystero.open({ ...address, turn }, events, 'bundled');
    try {
        const Peer = latest.config.rtcPolyfill;
        expect(() => new Peer({ iceServers: [] })).toThrow();
        const offer = new Peer(latest.config.rtcConfig);
        expect(() => offer.setConfiguration({ iceServers: [] })).toThrow('missing ICE server');
        turn.revoke();
        expect(offer.closed).toHaveBeenCalledTimes(1);
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(latest.leave).toHaveBeenCalledTimes(1);
        expect(() => new Peer(latest.config.rtcConfig)).toThrow();
        expect(() => trystero.open({ ...address, turn }, events)).toThrow();
    } finally {
        turn.revoke();
        await channel.close();
    }
});

test('revoking a shared grant aborts pending stats and a chunked send in different rooms synchronously', async () => {
    const turn = grant();
    const first = await joined(stats('relay', 'relay'), {}, turn);
    const a = latest;
    const second = await joined(stats(), {}, turn);
    const b = latest;
    try {
        a.connection.getStats = () => new Promise(() => {});
        const admission = a.receive({ byteLength: payload.length, metadata: copy });
        let signal: AbortSignal | undefined;
        b.action.send = async (_, options) => {
            signal = options.signal;
            return new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(Error('aborted'))));
        };
        const sending = second.send(copy, payload);
        await Bun.sleep(0);
        expect(signal?.aborted).toBe(false);
        turn.revoke();
        expect(signal?.aborted).toBe(true);
        expect(a.connection.closed).toHaveBeenCalledTimes(1);
        expect(b.connection.closed).toHaveBeenCalledTimes(1);
        expect(a.leave).toHaveBeenCalledTimes(1);
        expect(b.leave).toHaveBeenCalledTimes(1);
        expect(await admission).toBe(false);
        await expect(sending).rejects.toThrow('aborted');
        expect(rtcDiagnostics.snapshot()).toMatchObject({ route: 'idle', relayAllowed: false });
    } finally { turn.revoke(); await first.close(); await second.close(); }
});

test('expiry ends a passive listener and a direct peer even without a route change', async () => {
    jest.useFakeTimers();
    const turn = grant();
    const passive = trystero.open({ ...address, turn }, events, 'passive');
    const listener = latest;
    const channel = trystero.open({ ...address, turn }, events);
    try {
        latest.connection.getStats = async () => stats();
        latest.join();
        for (let i = 0; i < 12; i++) await Promise.resolve();
        expect(rtcDiagnostics.snapshot().route).toBe('direct');
        jest.advanceTimersByTime(61000);
        expect(turn.signal.aborted).toBe(true);
        expect(listener.leave).toHaveBeenCalledTimes(1);
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(await latest.receive({ byteLength: 1 })).toBe(false);
        await expect(channel.send(copy, payload)).rejects.toThrow();
    } finally { turn.revoke(); await passive.close(); await channel.close(); jest.useRealTimers(); }
});

test('revocation during the vendor leave grace period stops the peer before leave resolves', async () => {
    const turn = grant();
    const channel = await joined(stats('relay', 'relay'), {}, turn);
    let finish!: () => void;
    latest.leave.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const leaving = channel.close();
    try {
        expect(latest.connection.closed).not.toHaveBeenCalled();
        turn.revoke();
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(latest.leave).toHaveBeenCalledTimes(1);
    } finally { finish(); await leaving; turn.revoke(); }
});

test('a suspended tab rechecks expiry at delivery even when the timer has not fired', async () => {
    const turn = grant();
    const message = mock(async () => {});
    const channel = await joined(stats('relay', 'host'), { message }, turn);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(turn.expiresAt);
    try {
        latest.message(payload, copy);
        await Promise.resolve();
        expect(turn.signal.aborted).toBe(true);
        expect(latest.connection.closed).toHaveBeenCalledTimes(1);
        expect(message).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); turn.revoke(); await channel.close(); }
});

test('WebRTC unavailability is reported and prevents discovery from opening', () => {
    Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
    expect(rtcDiagnostics.snapshot().webrtc).toBe(false);
    expect(() => trystero.open(address, events)).toThrow('WebRTC unavailable');
    expect(rtcDiagnostics.snapshot().discovery).toBe('idle');
});

test('a peer owned by another room is rejected before the handshake even with identical credentials', async () => {
    const turn = grant();
    const first = await joined(stats(), {}, turn);
    const owner = latest;
    const connected = mock(async () => {});
    const second = trystero.open({ ...address, room: nonce(), turn }, { ...events, connected });
    try {
        latest.peer.connection = owner.connection;
        latest.join();
        await Bun.sleep(0);
        expect(connected).not.toHaveBeenCalled();
        expect(latest.leave).toHaveBeenCalledTimes(1);
        expect(owner.connection.closed).not.toHaveBeenCalled();
        await first.send(copy, payload);
        expect(owner.sent).toHaveLength(1);
    } finally { turn.revoke(); await first.close(); await second.close(); }
});

test('revocation from the first diagnostics notification cannot race room setup or peer join', async () => {
    for (const stage of ['discovering', 'joined']) {
        const turn = grant();
        const connected = mock(async () => {});
        const off = rtcDiagnostics.subscribe(status => {
            if (stage === 'discovering' ? status.discovery === 'connecting' : status.route === 'unknown') turn.revoke();
        });
        const channel = trystero.open({ ...address, turn }, { ...events, connected });
        try {
            latest.join();
            await Bun.sleep(0);
            expect(turn.signal.aborted).toBe(true);
            expect(connected).not.toHaveBeenCalled();
            expect(latest.connection.closed).toHaveBeenCalledTimes(1);
            expect(latest.leave).toHaveBeenCalledTimes(1);
            expect(rtcDiagnostics.snapshot()).toMatchObject({ discovery: 'idle', relayAllowed: false });
        } finally { off(); turn.revoke(); await channel.close(); }
    }
});
