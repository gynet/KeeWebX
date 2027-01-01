import { expect, mock, test } from 'bun:test';
import type { DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
import { reminderChoice, warmRelay } from './reminder-request';

const provider = { name: 'Phone', id: 'phone' };
const row = { provider, vaultRef: 'v', entryRef: 'e', versionRef: 'h', title: 'Login', username: 'test', vaultName: 'Lab' };
const account = { ...row, sources: [row], status: 'current' as const, recommended: row };
const source = { provider, matches: [row], status: 'ready' as const, online: true as const };
const view: DiscoverySnapshot = { checking: false, accounts: [account], sources: [source] };

test('one final, current row on the reminded device can go to approval', () => {
    expect(reminderChoice(view, provider.id)).toEqual({ account, row });
    expect(reminderChoice(view, 'other')).toBeUndefined();
    expect(reminderChoice({ ...view, checking: true }, provider.id)).toBeUndefined();
    expect(reminderChoice({ ...view, sources: [source, source] }, provider.id)).toBeUndefined();
    expect(reminderChoice({ ...view, accounts: [account, account] }, provider.id)).toBeUndefined();
    expect(reminderChoice({ ...view, accounts: [] }, provider.id)).toBeUndefined();
    for (const status of ['unknown', 'conflict', 'checking'] as const) {
        expect(reminderChoice({ ...view, accounts: [{ ...account, status }] }, provider.id)).toBeUndefined();
    }
    for (const matches of [[], [row, row], [{ ...row }]]) {
        expect(reminderChoice({ ...view, sources: [{ ...source, matches }] }, provider.id)).toBeUndefined();
    }
});

test('only an existing opt-in can warm the relay and failure leaves the reminder active', async () => {
    const signal = new AbortController().signal;
    const network = { relays: [], stun: [] };
    const requestRelay = mock(async (_signal: AbortSignal) => { throw Error('Unavailable'); });
    await warmRelay(network, signal);
    await warmRelay({ ...network, requestRelay }, signal);
    await warmRelay({ ...network, relayOnly: true }, signal);
    await warmRelay({ ...network, relayOnly: true, requestRelay }, AbortSignal.abort());
    expect(requestRelay).not.toHaveBeenCalled();
    await warmRelay({ ...network, relayOnly: true, requestRelay }, signal);
    expect(requestRelay).toHaveBeenCalledTimes(1);
    expect(requestRelay).toHaveBeenCalledWith(signal);
    expect(signal.aborted).toBe(false);
});
