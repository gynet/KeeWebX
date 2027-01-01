import { expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { createTurnGrant, type Network } from '@keewebx/p2p/transport';
import { defaultNetwork, readPreferences, savedNetwork, sessionNetwork } from '../services';
import { createConnectionLog } from '../connection-log';
import { pairingDiagnostics } from '../pairing-diagnostics';
import { container } from './mesh-dom';

mock.module('app/i18n', () => ({ t: (text: string) => text, currentLocale: () => 'en' }));
const { RelayOnly } = await import('../turn-settings');
const { PairingConnection } = await import('../pairing-connection');

test('Relay only requires local hosted access and never requests a grant from settings', async () => {
    const root = container();
    const select = mock((_value: boolean) => {});
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    const network: Network = defaultNetwork();
    const show = () => act(() => render(h(RelayOnly, { network, disabled: false, select }), root));
    const inputs = () => root.getElementsByTagName('input');
    const turn = createTurnGrant({ kind: 'self-hosted', url: 'turn:turn.example.org:3478?transport=udp',
        username: String(Math.floor(Date.now() / 1000) + 180), credential: btoa('synthetic-test-value') });
    try {
        await show();
        expect(inputs()).toHaveLength(0);
        network.requestRelay = requestRelay;
        await show();
        expect(root.textContent).toContain('Both devices must allow KeeWebX Relay');
        for (const enabled of [true, false]) {
            const input = inputs()[0];
            expect(input.checked).toBe(!enabled);
            input.checked = enabled;
            await act(() => { input.dispatchEvent(new Event('change')); });
            expect(select).toHaveBeenLastCalledWith(enabled);
            expect(input.checked).toBe(!enabled);
            network.relayOnly = enabled;
            await show();
            expect(inputs()[0].checked).toBe(enabled);
        }
        network.turn = turn;
        await show();
        expect(inputs()).toHaveLength(0);
        expect(requestRelay).not.toHaveBeenCalled();
    } finally {
        turn.revoke();
        await act(() => render(null, root));
    }
});

test('a saved relay-only restriction cannot become a direct connection without a provider', () => {
    const saved = { enabled: true, network: defaultNetwork() };
    expect(readPreferences(() => JSON.stringify(saved)).enabled).toBe(true);
    expect(readPreferences(() => JSON.stringify({ ...saved, relayOnly: true })).enabled).toBe(false);
});

test('live sessions keep relay policy while saved discovery settings keep only server lists', () => {
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    const network = { ...defaultNetwork(), requestRelay, relayOnly: true };
    const pinned = sessionNetwork(network);
    expect(savedNetwork(network)).toEqual(defaultNetwork());
    network.relayOnly = false;
    network.relays.pop();
    expect(pinned.relayOnly).toBe(true);
    expect(pinned.requestRelay).toBe(requestRelay);
    expect(pinned.relays).toEqual(defaultNetwork().relays);
    expect(requestRelay).not.toHaveBeenCalled();
});

test('pairing displays and records relay-only policy without reporting a direct attempt', async () => {
    const root = container();
    const log = createConnectionLog(() => ({ getItem: () => null, setItem() {}, removeItem() {} }));
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    const trace = pairingDiagnostics({ ...defaultNetwork(), requestRelay, relayOnly: true }, log);
    trace.begin(true);
    expect(trace.network.relayOnly).toBe(true);
    expect(log.summary()).toContain('pair.relay_only');
    try {
        await act(() => render(h(PairingConnection, { network: trace.network, phase: 'direct', onSettings() {} }), root));
        expect(root.textContent).toContain('Relay only');
        expect(root.textContent).toContain('Trying KeeWebX Relay');
        expect(root.textContent).not.toContain('direct');
        expect(requestRelay).not.toHaveBeenCalled();
    } finally { await act(() => render(null, root)); }
});
