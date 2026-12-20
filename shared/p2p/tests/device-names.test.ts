import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { route } from '../src/pairing';
import { connect, normalizeDeviceName, normalizeDeviceVersion, type DeviceNameEvents } from '../src/session';
import type { PairTransport } from '../src/transport';
import { link, me, network } from './link';

test('display versions accept bounded releases, prereleases and build identifiers only', () => {
    for (const version of ['0.5.0', '12.34.567', '0.5.0-beta.7', '0.5.0-beta.7+abcdef1', '1.0.0-rc-1+001.linux',
        '1.0.0+' + 'a'.repeat(42)]) expect(normalizeDeviceVersion(version)).toBe(version);
    for (const invalid of [undefined, null, {}, 5, '', 'v0.5.0', '0.5', '0.5.0.1', '01.2.3', '1.0.0-01',
        '1.0.0+', '1.0.0-', '0.5.0-beta..7', '0.5.0+x+y', '0.5.0+/', '0.5.0 ', '0.5.0\n', ' 0.5.0',
        '0.5.0-α', '0.5.0+<tag>', '0.5.0+\u202ex', '1.0.0+' + 'a'.repeat(43)]) {
        expect(normalizeDeviceVersion(invalid)).toBeUndefined();
    }
});

async function versionPeers(ends: DeviceNameEvents[], paired = true) {
    const wire = link(), address = await route(nonce(), network, 'catalog');
    const frames: string[][] = [];
    const transport: PairTransport = {
        open(address, events) {
            const channel = wire.transport.open(address, events);
            const send = channel.send;
            channel.send = (frame, ...args) => {
                if (frame[0] === 'data') frames.push(frame.slice(3));
                return send(frame, ...args);
            };
            return channel;
        }
    };
    const keys = await Promise.all([me(), me()]);
    const messages: string[][] = [];
    const sessions = keys.map((key, i) => connect(transport, address, key, 'catalog-v1', paired ? keys[1 - i].publicKey : undefined, {
        ...ends[i], check() {}, async ready() {}, async message(fields) { messages.push(fields); }, closed() {}
    }));
    return {
        wire, sessions, messages, frames,
        async [Symbol.asyncDispose]() { await Promise.all(sessions.map(session => session.close())); }
    };
}

test('paired browsers and nodes exchange one version each and leave the catalog stream intact', async () => {
    const labels = ['0.5.0-beta.7+abcdef1', '0.5.0-beta.7'];
    const seen: string[][] = [[], []];
    await using pair = await versionPeers(labels.map((deviceVersion, index) => ({
        deviceVersion, versioned(version) { seen[index].push(version); }
    })));
    const { wire, sessions, messages } = pair;
    expect(wire.queue).toHaveLength(0);
    expect(seen).toEqual([[], []]);
    for (const endpoint of wire.endpoints) expect(JSON.stringify(endpoint.address)).not.toContain('0.5.0');
    await wire.handshake();
    expect(sessions.every(session => session.deviceVersions)).toBe(true);
    await sessions[0].send(['device-version', '1.0.0']);
    await sessions[1].send(['listed']);
    await wire.drain();
    expect(seen).toEqual([[labels[1]], [labels[0]]]);
    expect(messages).toEqual([['listed']]);
});

test('component versions extend a single proven version frame independently of ownership transfer', async () => {
    const seen: [string, string | undefined][] = [];
    const versioned = (app: string, component?: string) => { seen.push([app, component]); };
    await using pair = await versionPeers([
        { deviceVersion: '0.5.0-beta.8', componentVersion: '0.1.0', versioned },
        { deviceVersion: '0.5.0', versioned }
    ]);
    expect(pair.sessions.some(session => session.componentVersions)).toBe(false);
    await pair.wire.handshake();
    expect(pair.sessions.every(session => session.componentVersions && !session.ownerTransfer)).toBe(true);
    expect(pair.frames).toEqual([['device-version', '0.5.0-beta.8', '0.1.0'], ['device-version', '0.5.0']]);
    expect(seen).toEqual([['0.5.0-beta.8', '0.1.0'], ['0.5.0', undefined]]);
    await pair.sessions[0].send(['device-version', '0.6.0', '0.2.0']);
    await pair.wire.drain();
    expect(seen).toHaveLength(2);
    expect(pair.messages).toEqual([]);
});

test('an app-only version peer gets exactly one original two-field report and no extra sequence number', async () => {
    await using pair = await versionPeers([
        { deviceVersion: '0.5.0-beta.8', componentVersion: '0.1.0' },
        { deviceVersion: '0.5.0-beta.7' }
    ]);
    await pair.wire.handshake();
    expect(pair.sessions.every(session => session.deviceVersions && !session.componentVersions)).toBe(true);
    expect(pair.frames).toEqual([['device-version', '0.5.0-beta.8'], ['device-version', '0.5.0-beta.7']]);
    await pair.sessions[0].send(['listed']);
    expect(pair.wire.queue[0].frame[1]).toBe('2');
    await pair.wire.drain();
    expect(pair.messages).toEqual([['listed']]);
});

test.each(['legacy', 'unpaired'])('a %s connection receives no version message or extra sequence number', async mode => {
    const capable = { deviceVersion: '0.5.0-beta.7', componentVersion: '0.1.0' };
    await using pair = await versionPeers([capable, mode === 'legacy' ? {} : capable], mode !== 'unpaired');
    await pair.wire.handshake();
    expect(pair.frames).toEqual([]);
    expect(pair.sessions.every(session => !session.deviceVersions && !session.componentVersions)).toBe(true);
    if (mode === 'unpaired') {
        expect(pair.wire.endpoints.some(({ events }) => events.deviceVersions || events.componentVersions)).toBe(false);
    }
    await pair.sessions[0].send(['listed']);
    expect(pair.wire.queue[0].frame[1]).toBe('1');
    await pair.wire.drain();
    expect(pair.messages).toEqual([['listed']]);
});

test('a late capability cannot make an unnegotiated component report replace the original version', async () => {
    const seen: string[] = [];
    await using pair = await versionPeers([{ versioned(app) { seen.push(app); } }, { versioned() {} }]);
    const remote = pair.wire.endpoints[1].events;
    remote.componentVersions = false;
    await pair.wire.handshake();
    remote.componentVersions = true;
    expect(pair.sessions[0].componentVersions).toBe(false);
    await pair.sessions[1].send(['device-version', '1.2.3', '0.1.0']);
    await pair.sessions[1].send(['device-version', '2.0.0']);
    await pair.wire.drain();
    expect(seen).toEqual(['2.0.0']);
});

test('invalid optional component metadata preserves the app version without disconnecting', async () => {
    const seen: [string, string | undefined][] = [];
    const versioned = (app: string, component?: string) => { seen.push([app, component]); };
    await using pair = await versionPeers([
        { deviceVersion: '0.5.0', componentVersion: 'bad', versioned },
        { deviceVersion: 'bad', componentVersion: '0.1.0', versioned }
    ]);
    await pair.wire.handshake();
    expect(pair.frames).toEqual([['device-version', '0.5.0']]);
    expect(seen).toEqual([['0.5.0', undefined]]);
    const sender = pair.sessions[1];
    await sender.send(['device-version', '1.2.3\n']);
    await sender.send(['device-version', '1.2.1', '0.1.0', 'extra']);
    await sender.send(['device-version', '1.2.2'], new ArrayBuffer(1));
    await sender.send(['device-version', '1.2.3', 'invalid']);
    await sender.send(['device-version', '1.2.4', '0.1.0']);
    await sender.send(['listed']);
    await pair.wire.drain();
    expect(seen).toEqual([['0.5.0', undefined], ['1.2.3', undefined]]);
    expect(pair.messages).toEqual([['listed']]);
});

test('device names trim spaces and reject controls, bidi overrides and malformed strings', () => {
    expect(normalizeDeviceName('  书房 Mini  ')).toBe('书房 Mini');
    expect(normalizeDeviceName('a'.repeat(50))).toHaveLength(50);
    for (const value of ['', '    ', 'a'.repeat(51), '\tNode', 'Node\n', 'x\0y', 'x\u0085y', 'x\u2028y',
        '\u202eNode', '\u2068Node\u2069', '\u200fNode', '\u061cNode', '\ud800']) {
        expect(() => normalizeDeviceName(value)).toThrow('invalid device name');
    }
});

async function peers(support = true) {
    const wire = link();
    const address = await route(nonce(), network, 'catalog');
    const transport: PairTransport = {
        open(address, events) {
            return { ...wire.transport.open(address, events), deviceNames: support && events.deviceNames };
        }
    };
    const keys = await Promise.all([me(), me()]);
    const names: string[][] = [[], []], messages: string[][] = [];
    const sessions = keys.map((key, i) => connect(transport, address, key, 'catalog', keys[1 - i].publicKey, {
        deviceName: i ? 'Node' : 'Browser', named(name) { names[i].push(name); },
        check() {}, async ready() {}, async message(fields) { messages.push(fields); }, closed() {}
    }));
    return {
        wire, names, messages, sessions,
        async [Symbol.asyncDispose]() { await Promise.all(sessions.map(session => session.close())); }
    };
}

test('only a proven peer receives the latest pending name and subsequent signed renames', async () => {
    await using pair = await peers();
    const { wire, names, messages, sessions: [browser] } = pair;
    await browser.rename!('  Laptop  ');
    expect(wire.queue).toHaveLength(0);
    expect(browser.deviceNames).toBe(false);
    await wire.handshake();
    expect(names).toEqual([['Node'], ['Laptop']]);
    expect(browser.deviceNames).toBe(true);
    await browser.send(['listed']);
    await browser.rename!('Studio');
    await browser.send(['list-end']);
    await wire.drain();
    expect(messages).toEqual([['listed'], ['list-end']]);
    expect(names[1]).toEqual(['Laptop', 'Studio']);
    await expect(browser.rename!('x\u202ey')).rejects.toThrow('invalid device name');
    expect(wire.queue).toHaveLength(0);
});

test('a legacy peer sees neither a name nor any extra sequence numbers', async () => {
    await using pair = await peers(false);
    await pair.wire.handshake();
    const [browser] = pair.sessions;
    await browser.rename!('Laptop');
    await browser.send(['listed']);
    expect(pair.wire.queue).toHaveLength(1);
    expect(pair.wire.queue[0].frame[1]).toBe('1');
    await pair.wire.drain();
    expect(pair.names).toEqual([[], []]);
    expect(pair.messages).toEqual([['listed']]);
});

test('neither a modified frame nor a signed invalid name can update the receiving end', async () => {
    for (const modified of [true, false]) {
        await using pair = await peers();
        await pair.wire.handshake();
        await pair.sessions[0].send(['device-name', modified ? 'Laptop' : 'x\ny']);
        if (modified) pair.wire.queue[0].frame[4] = 'Other';
        await expect(pair.wire.drain()).rejects.toThrow();
        expect(pair.names[1]).toEqual(['Browser']);
        expect(pair.messages).toHaveLength(0);
    }
});
