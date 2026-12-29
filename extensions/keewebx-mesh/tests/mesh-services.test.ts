import { test, expect } from 'bun:test';
import { defaultNetwork, parseServices, serviceFields, savedNetwork } from '../services';
import { readDiscoveryPreferences } from '../discovery-preferences';
import { suggestedTurnUrl } from '../turn-suggestion';
import { defaultDiscoveryRelays, suggestedDiscoveryRelay } from '@keewebx/p2p/transport';

test('first start, storage denial and corrupt settings cannot enable public services', () => {
    const paused = { enabled: false, network: defaultNetwork() };
    for (const value of [null, '', 'null', '{', 'true', '{"enabled":true}', '{"enabled":true,"network":{"relays":[],"stun":[]}}']) {
        expect(readDiscoveryPreferences(() => value)).toEqual(paused);
    }
    expect(readDiscoveryPreferences(() => { throw Error('Storage denied'); })).toEqual(paused);
    expect(readDiscoveryPreferences(() => JSON.stringify({ enabled: 'true', network: defaultNetwork() }))).toEqual(paused);
});

test('client choices round trip without supplementing empty STUN or custom relay lists', () => {
    for (const network of [
        defaultNetwork(),
        { relays: ['wss://relay.damus.io', 'wss://nos.lol'], stun: ['stun:custom.test:3478'] },
        { relays: ['wss://custom.test/subpath'], stun: [] },
        { relays: ['wss://one.test', 'wss://two.test'], stun: ['stun:lan.test:3478'] }
    ]) {
        expect(parseServices(serviceFields(network))).toEqual(network);
        for (const enabled of [false, true]) {
            const saved = { enabled, network };
            expect(readDiscoveryPreferences(() => JSON.stringify(saved))).toEqual(saved);
        }
    }
    expect(parseServices({ relays: '  wss://one.test\r\n\twss://two.test ', stun: '  \n' }))
        .toEqual({ relays: ['wss://one.test', 'wss://two.test'], stun: [] });
});

test('reject a whole invalid service list and keep the preset independent of edits', () => {
    const initial = defaultNetwork();
    const changed = defaultNetwork();
    changed.relays.pop();
    changed.stun.length = 0;
    expect(defaultNetwork()).toEqual(initial);
    for (const fields of [
        { relays: '  ', stun: '' },
        { relays: 'wss://secure.test\nws://invalid.test', stun: '' },
        { relays: 'wss://secure.test', stun: 'stun:one.test\nturn:two.test' }
    ]) expect(() => parseServices(fields)).toThrow();
});

test('stored network settings cannot authorize TURN or include credentials', () => {
    const network = defaultNetwork();
    const stored = { enabled: true, network: { ...network, turn: { kind: 'self-hosted', url: 'turn:example.test' } } };
    expect(readDiscoveryPreferences(() => JSON.stringify(stored))).toEqual({ enabled: false, network });
    const extra = { ...network, username: 'temporary', credential: 'do not persist' };
    expect(readDiscoveryPreferences(() => JSON.stringify({ enabled: true, network: extra }))).toEqual({ enabled: true, network });
    expect(savedNetwork(extra)).toEqual(network);
});

test('discovery and STUN reject ambiguous numeric hosts on input and preference reload', () => {
    for (const host of ['127.1', '010.000.000.001', '0x7f000001', '2130706433', '127.0.0.01']) {
        for (const fields of [
            { relays: 'wss://' + host + ':443/ws', stun: '' },
            { relays: 'wss://relay.test', stun: 'stun:' + host }
        ]) {
            expect(() => parseServices(fields)).toThrow();
            const network = { relays: [fields.relays], stun: fields.stun ? [fields.stun] : [] };
            expect(readDiscoveryPreferences(() => JSON.stringify({ enabled: true, network })).enabled).toBe(false);
        }
    }
    const input = { relays: 'wss://192.0.2.4:443/relay\nwss://[::1]/test', stun: 'stun:127.0.0.1:3478' };
    expect(serviceFields(parseServices(input))).toEqual(input);
});

test('the two-service preset gets a suggestion without rewriting browser preferences or STUN', () => {
    expect(defaultNetwork().relays).toEqual(defaultDiscoveryRelays());
    const old = { relays: ['wss://relay.damus.io', 'wss://nos.lol'], stun: [] };
    const previous = JSON.stringify({ enabled: true, network: old });
    const { network } = readDiscoveryPreferences(() => previous);
    const suggestion = suggestedDiscoveryRelay(network);
    expect(suggestion).toBe('wss://relay.primal.net');
    expect(network).toEqual(old);
    for (const relays of [defaultNetwork().relays, [...old.relays].reverse(), [old.relays[0]],
        [old.relays[0], 'wss://custom.example']]) {
        expect(suggestedDiscoveryRelay({ relays, stun: [] })).toBeUndefined();
    }
});

test('a static host can suggest one TURN address, without credentials or service activation', () => {
    expect(suggestedTurnUrl(' turns:MY.example.org?transport=tcp ')).toBe('turns:my.example.org:5349?transport=tcp');
    for (const invalid of [null, undefined, '', 'https://example.org', 'turns:server.test?transport=udp',
        'turn:u:p@host.test?transport=udp', 'turn:example.test?transport=udp&password=x']) {
        expect(suggestedTurnUrl(invalid)).toBe('');
    }
    const network = defaultNetwork();
    expect(readDiscoveryPreferences(() => JSON.stringify({ enabled: true, allowKeeWebXRelay: true, network })))
        .toEqual({ enabled: true, network });
});

test('only the exact unmarked old preset upgrades once and retains STUN and sync consent', () => {
    const relays = ['wss://relay.damus.io', 'wss://nos.lol'];
    const stun = ['stun:stun.l.google.com:19302'];
    for (const enabled of [true, false]) {
        let saved = JSON.stringify({ enabled, network: { relays, stun } });
        const writes: string[] = [];
        const load = () => readDiscoveryPreferences(() => saved, value => { writes.push(value); saved = value; });
        const next = { enabled, discoverySource: 'default', network: { relays: defaultDiscoveryRelays(), stun } };
        expect(load()).toEqual(next);
        expect(JSON.parse(saved)).toEqual(next);
        expect(load()).toEqual(next);
        expect(writes).toHaveLength(1);
    }
    for (const entry of [
        { discoverySource: 'custom', network: { relays, stun } },
        { network: { relays: [...relays].reverse(), stun } },
        { network: { relays, stun: [] } },
        { network: { relays: [...relays, 'wss://local.example'], stun } }
    ]) {
        const writes: string[] = [];
        expect(readDiscoveryPreferences(() => JSON.stringify(entry), value => writes.push(value)).network).toEqual(entry.network);
        expect(writes).toHaveLength(0);
    }
    const record = JSON.stringify({ enabled: true, network: { relays, stun } });
    expect(readDiscoveryPreferences(() => record, () => { throw Error('quota'); }).network.relays).toEqual(defaultDiscoveryRelays());
});
