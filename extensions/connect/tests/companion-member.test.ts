import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import * as sdk from '@keewebx/connect-sdk/mesh/client';
import type { CompanionEndpoint } from '../client/mesh/companion';

const login = 'https://login.keewebx.test:8443';
const companion = 'https://client.keewebx.test:8443';
const entry = { username: 'synthetic', password: 'fixture-only' };
const member = {
    mode: 'member', network: {} as sdk.ClientNetwork, grant: { id: 'trusted' } as sdk.FillGrant,
    profile: { link: { origin: login } } as sdk.ConnectProfile
} as const;

const original = new Map(['window', 'location', '__CONNECT_LAB_LOGIN__', '__CONNECT_LAB_COMPANION__'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

afterEach(() => {
    mock.restore();
    for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function popup(endpoint: CompanionEndpoint = member) {
    let receive: ((event: object) => void) | undefined;
    const target = {
        isSecureContext: true,
        opener: { closed: false },
        addEventListener(name: string, listener: (event: object) => void) {
            if (name === 'message') receive = listener;
        },
        removeEventListener(name: string) {
            if (name === 'message') receive = undefined;
        }
    };
    Object.assign(target, { top: target });
    for (const [key, value] of Object.entries({ window: target, location: new URL(companion),
        __CONNECT_LAB_LOGIN__: login, __CONNECT_LAB_COMPANION__: companion })) {
        Object.defineProperty(globalThis, key, { value, configurable: true });
    }
    const { startCompanion } = await import('../client/mesh/companion');
    const { accepted, cancel, filled } = await import('../client/mesh/handoff');
    const direct = spyOn(sdk, 'requestMeshFill').mockResolvedValue(entry);
    const delegated = spyOn(sdk, 'requestMemberFill').mockResolvedValue(entry);
    const provision = mock(async (_origin: string, _signal: AbortSignal) => endpoint);
    const replies: unknown[] = [];
    const reports: string[] = [];
    let close!: () => void;
    let deliver!: () => void;
    const closed = new Promise<void>(resolve => { close = resolve; });
    const delivered = new Promise<void>(resolve => { deliver = resolve; });
    const port = { postMessage: (reply: unknown) => { replies.push(reply); deliver(); }, close,
        onmessage: undefined as ((message: { data: string }) => void) | undefined };
    const handoff = (fields = {}, event = {}) => receive?.({
        isTrusted: true, source: target, origin: companion, ports: [port],
        data: { kind: accepted, origin: login, until: Date.now() + 30_000, ...fields }, ...event
    });
    const stop = startCompanion(provision, report => reports.push(report));
    return { direct, delegated, provision, handoff, delivered, closed, replies, reports, stop, target,
        acknowledge: () => port.onmessage!({ data: filled }),
        cancel: () => port.onmessage!({ data: cancel }) };
}

test('only an exact, unexpired handoff can use the trusted member grant, once', async () => {
    const p = await popup();
    p.handoff({}, { isTrusted: false });
    p.handoff({}, { origin: login });
    p.handoff({}, { source: {} });
    p.handoff({}, { ports: [] });
    p.handoff({}, { ports: [{}, {}] });
    p.handoff({ origin: 'https://login.keewebx.test' });
    p.handoff({ until: Date.now() - 1 });
    p.handoff({ until: Date.now() + 90_000 });
    p.handoff({ mode: 'member', grant: {}, profile: { keys: {} } });
    expect(p.provision).not.toHaveBeenCalled();
    p.handoff();
    p.handoff();
    await p.delivered;
    expect(p.reports).toEqual(['Waiting for approval']);
    p.acknowledge();
    await p.closed;
    expect(p.reports.at(-1)).toBe('Filled · Review before signing in');
    expect(p.provision).toHaveBeenCalledTimes(1);
    const [origin, signal] = p.provision.mock.calls[0];
    expect(origin).toBe(login);
    expect(p.delegated).toHaveBeenCalledWith(member.network, member.profile, member.grant, login, signal);
    expect(p.direct).not.toHaveBeenCalled();
    expect(p.replies).toEqual([entry]);
    expect(signal.aborted).toBe(true);
});

for (const scenario of ['denied', 'offline']) {
    test('member ' + scenario + ' never falls back to the original provider', async () => {
        const p = await popup();
        if (scenario === 'denied') p.delegated.mockResolvedValueOnce(null);
        else p.delegated.mockRejectedValueOnce(Error('private reason'));
        p.handoff();
        await p.closed;
        expect(p.replies).toEqual([null]);
        expect(p.direct).not.toHaveBeenCalled();
        expect(p.reports.join(' ')).not.toContain('private reason');
    });
}

test('cancelling during member approval aborts the query and discards a late reply', async () => {
    const p = await popup();
    p.delegated.mockImplementationOnce(async () => { p.cancel(); return entry; });
    p.handoff();
    await p.closed;
    expect(p.delegated.mock.calls[0][4].aborted).toBe(true);
    expect(p.direct).not.toHaveBeenCalled();
    expect(p.replies).toEqual([]);
});

test('a member profile for a different site cannot start either transport', async () => {
    const p = await popup({ ...member, profile: { link: { origin: companion } } as sdk.ConnectProfile });
    p.handoff();
    await p.closed;
    expect(p.delegated).not.toHaveBeenCalled();
    expect(p.direct).not.toHaveBeenCalled();
    expect(p.replies).toEqual([null]);
});

test('the original trusted provider still uses one direct request', async () => {
    const p = await popup({ origin: login, current: () => true } as sdk.MeshFillClient);
    p.handoff();
    await p.delivered;
    p.acknowledge();
    await p.closed;
    expect(p.direct).toHaveBeenCalledTimes(1);
    expect(p.delegated).not.toHaveBeenCalled();
    expect(p.replies).toEqual([entry]);
});

test('a premature field receipt ends the handoff before any Mesh query', async () => {
    const p = await popup();
    p.handoff();
    p.acknowledge();
    await p.closed;
    expect(p.reports.at(-1)).toBe('Request ended');
    expect(p.delegated).not.toHaveBeenCalled();
    expect(p.replies).toEqual([null]);
});

test('only the approved fields cross the port, and cancellation cannot acknowledge a fill', async () => {
    const p = await popup();
    p.delegated.mockResolvedValueOnce({ ...entry, extra: 'unrelated' } as typeof entry);
    p.handoff();
    await p.delivered;
    p.cancel();
    await p.closed;
    p.acknowledge();
    expect(p.replies).toEqual([entry]);
    expect(p.reports.at(-1)).toBe('Request ended');
});

for (const scenario of ['closed opener', 'changed URL', 'cancelled popup']) {
    test(scenario + ' during approval discards the response', async () => {
        const p = await popup();
        p.delegated.mockImplementationOnce(async () => {
            if (scenario === 'closed opener') p.target.opener.closed = true;
            else if (scenario === 'changed URL') location.hash = 'elsewhere';
            else p.stop!();
            return entry;
        });
        p.handoff();
        await p.closed;
        expect(p.reports.at(-1)).toBe('Request ended');
        expect(p.replies).toEqual([null]);
        expect(p.provision.mock.calls[0][1].aborted).toBe(true);
    });
}
