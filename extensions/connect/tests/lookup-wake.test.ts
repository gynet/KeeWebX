import { afterEach, expect, mock, test } from 'bun:test';
import type { AutofillHost } from 'app/extension-host/sync-contribution';
import { browserScope } from '../app/mesh/beta';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';

let valid = true;
mock.module('app/extension-host/notifications', () => ({
    notificationWake: async (_event: MessageEvent, peer: { admission: string }) =>
        peer.admission === 'bound' ? () => valid : undefined
}));
const { LookupWake } = await import('../app/mesh/wake');
const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
});

function setup(only = true) {
    const page = { hidden: false };
    valid = true;
    Object.assign(globalThis, { document: page });
    const requestRelay = mock(async () => { throw Error('Relay down'); });
    const host = new AbortController();
    const wake = new LookupWake({
        signal: host.signal, network: { relayOnly: only, requestRelay },
        clients: ['bound', 'other'].map(admission => ({ admission, origin: browserScope }))
    } as unknown as AutofillHost);
    const hint = async () => {
        wake.receive({} as MessageEvent);
        await Promise.resolve();
        await Promise.resolve();
    };
    return { wake, host, page, requestRelay, hint };
}

test('a hint can arrive before the foreground lease, never warms another link and never restarts a channel', async () => {
    const { wake, host, page, requestRelay, hint } = setup();
    page.hidden = true;
    await hint();
    expect(requestRelay).not.toHaveBeenCalled();
    page.hidden = false;
    wake.bind('other', host.signal, () => true);
    wake.bind('bound', host.signal, () => false);
    expect(requestRelay).not.toHaveBeenCalled();
    wake.bind('bound', host.signal, () => true);
    await hint();
    expect(requestRelay).toHaveBeenCalledTimes(1);
    expect(host.signal.aborted).toBe(false);
});

test('opt-out, stale or aborted leases and non-strict modes cannot prefetch a grant', async () => {
    for (const scenario of ['opt-out', 'aborted', 'automatic', 'hidden']) {
        const { wake, host, page, requestRelay, hint } = setup(scenario !== 'automatic');
        if (scenario === 'hidden') page.hidden = true;
        await hint();
        if (scenario === 'opt-out') valid = false;
        if (scenario === 'aborted') host.abort();
        wake.bind('bound', host.signal, () => true);
        expect(requestRelay).not.toHaveBeenCalled();
    }
});

test('a bound wake shortens only its pending retry and cancellation retires the other timer', async () => {
    using clock = deadlineClock();
    const { wake, host, hint, requestRelay } = setup(false);
    const released = mock(() => {});
    const own = wake.delay('bound', host.signal);
    const other = wake.delay('other', host.signal).then(released);
    await hint();
    await own;
    expect(released).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(1);
    host.abort();
    await other;
    expect(clock.pendingCount).toBe(0);
    expect(requestRelay).not.toHaveBeenCalled();
});
