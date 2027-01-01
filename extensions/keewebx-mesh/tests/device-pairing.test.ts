import { afterAll, expect, mock, test } from 'bun:test';
import { nonce, type Identity } from '@keewebx/crypto';
import { pair, pairTemporary, type Pair, type PairReview } from '@keewebx/p2p/pairing';
import { createTurnGrant, type Network, type PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { connectionLog } from '../connection-log';
import { devicePairing, type DevicePairingEvents } from '../device-pairing';
import { requestLifetime, type JoinRequest } from '../join-request';
import { parseDeviceInvitation, type MemberInvitationHost } from '../member-invitation';
import type { Device } from '../store';

const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
const page = Object.assign(new EventTarget(), { hidden: false });
Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
afterAll(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
});

function hide(hidden: boolean) {
    page.hidden = hidden;
    page.dispatchEvent(new Event('visibilitychange'));
}

interface TemporaryHost {
    browser?: DevicePairingEvents['browser'];
    connectDisabled?: boolean;
    verify?(): Promise<void>;
    active?(): boolean;
}

function browser(transport: PairTransport, identity: Identity, options: Partial<MemberInvitationHost> &
        { network?: Network; showJoinCode?: 'member' | 'owner'; expectHeadless?: boolean },
        temporary?: TemporaryHost) {
    const devices = { find: mock(async () => undefined), commit: mock(async (device: Device) => device) };
    const installed = mock(() => {});
    const events = {
        showJoinCode: options.showJoinCode, expectHeadless: options.expectHeadless,
        temporary: !!temporary, browser: temporary?.browser, connectDisabled: temporary?.connectDisabled,
        current: () => true, invite: mock((_text: string) => {}), compare: mock((_code: string, _review?: PairReview) => {}),
        verifying: mock(() => {}), paired: mock(() => {}), requested: mock(() => {}), failed: mock(() => {})
    };
    const saveRequest = mock(async (request: JoinRequest, current: () => boolean) => {
        expect(current()).toBe(true);
        await options.saveRequest?.(request, current);
    });
    const attempt = devicePairing({
        transport, network, name: 'Browser', membership: {}, ...options, saveRequest,
        active: temporary?.active ?? (() => true), verify: temporary?.verify,
        identity: async () => identity, devices, installed, ended() {}
    }, events);
    function expectNoDevice() {
        expect(devices.find).not.toHaveBeenCalled();
        expect(devices.commit).not.toHaveBeenCalled();
        expect(installed).not.toHaveBeenCalled();
        expect(events.paired).not.toHaveBeenCalled();
    }
    return { ...attempt, ...events, saveRequest, expectNoDevice, installed, devices };
}

function expectStagedRequest(member: ReturnType<typeof browser>, joining: ReturnType<typeof browser>,
    expected: Omit<JoinRequest, 'secret'>, text: string) {
    for (const side of [member, joining]) {
        expect(side.saveRequest).toHaveBeenCalledTimes(1);
        expect(side.requested).toHaveBeenCalledTimes(1);
        expect(side.failed).not.toHaveBeenCalled();
        side.expectNoDevice();
    }
    const [request, current] = member.saveRequest.mock.calls[0];
    expect(current()).toBe(false);
    expect(request).toEqual(joining.saveRequest.mock.calls[0][0]);
    expect(request).toEqual({ ...expected, secret: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(text).not.toContain(request.secret);
}

function expectNoCredential(...sides: ReturnType<typeof browser>[]) {
    for (const side of sides) {
        expect(side.devices.commit).not.toHaveBeenCalled();
        expect(side.installed).not.toHaveBeenCalled();
        expect(side.saveRequest).not.toHaveBeenCalled();
        expect(side.paired).not.toHaveBeenCalled();
        expect(side.requested).not.toHaveBeenCalled();
    }
}

async function temporaryBrowsers(member: boolean, applicantShows: boolean, options: TemporaryHost = {}) {
    const wire = link();
    const [owner, applicant] = await Promise.all([me(), me()]);
    const inviter = member ? await me() : owner;
    const membership = { networkId: nonce(), ownerKey: owner.publicKey };
    const inviting = browser(wire.transport, inviter, { membership, memberInvite: member, name: 'Phone' }, options);
    const joining = browser(wire.transport, applicant, { name: 'Laptop' }, {});
    const [issuer, scanner] = applicantShows ? [joining, inviting] : [inviting, joining];
    const show = await issuer.start();
    const text = issuer.invite.mock.calls[0][0];
    const scan = await scanner.start(text);
    return {
        wire, membership, inviter, applicant, inviting, joining, text, show, scan,
        [Symbol.dispose]() { show.stop(); scan.stop(); }
    };
}

test.each([
    ['owner', 'inviter'], ['owner', 'applicant'], ['member', 'inviter'], ['member', 'applicant']
])('the %s pairing path requires both approvals and respects the signed role (%s shows QR)',
    async (role, issuer) => {
        const member = role === 'member';
        using session = await temporaryBrowsers(member, issuer === 'applicant');
        const { inviting, joining, inviter, applicant, membership, wire, text, show, scan } = session;
        expect(JSON.parse(text)[0]).toBe('kwx4');
        expect(text).not.toContain(membership.networkId);
        await wire.handshake();
        const [code, review] = joining.compare.mock.calls[0];
        expect(review).toMatchObject({
            ...membership, kind: member ? 'request' : 'membership', key: inviter.publicKey,
            remote: { role, name: 'Phone' }
        });
        expect(inviting.compare).toHaveBeenCalledWith(code, expect.objectContaining({
            key: applicant.publicKey, remote: { role: 'applicant', name: 'Laptop' }
        }));
        expectNoCredential(inviting, joining);
        await show.accept!();
        await wire.drain();
        expectNoCredential(inviting, joining);
        await scan.accept!();
        await wire.drain();
        wire.endpoints.at(-1)!.events.closed();
        if (member) {
            expectStagedRequest(inviting, joining, {
                ...membership, inviterKey: inviter.publicKey, applicantKey: applicant.publicKey,
                applicantName: 'Laptop', expiresAt: JSON.parse(text)[1] + requestLifetime
            }, text);
            return;
        }
        const secret = joining.devices.commit.mock.calls[0][0].secret;
        expect(text).not.toContain(secret);
        for (const [side, remote, name] of [[joining, inviter, 'Phone'], [inviting, applicant, 'Laptop']] as const) {
            expect(side.devices.commit).toHaveBeenCalledTimes(1);
            expect(side.paired).toHaveBeenCalledWith(expect.objectContaining({
                ...membership, secret, key: remote.publicKey, name, roster: true
            }));
            expect(side.saveRequest).not.toHaveBeenCalled();
            expect(side.failed).not.toHaveBeenCalled();
        }
    });

test.each(['stop', 'lock', 'role change'])('a delayed temporary approval is discarded after a %s', async action => {
    let active = true;
    const decision = Promise.withResolvers<void>();
    const checking = Promise.withResolvers<void>();
    using session = await temporaryBrowsers(false, true, {
        active: () => active,
        async verify() { checking.resolve(); await decision.promise; }
    });
    const { wire, show, scan, inviting, joining } = session;
    await wire.handshake();
    await show.accept!();
    await wire.drain();
    const pending = scan.accept!();
    await checking.promise;
    expectNoCredential(inviting, joining);
    if (action === 'lock') active = false;
    if (action === 'stop') scan.stop();
    if (action === 'role change') decision.reject(Error('changed'));
    else decision.resolve();
    await pending;
    await wire.drain();
    expectNoCredential(inviting, joining);
    expect(inviting.devices.find).not.toHaveBeenCalled();
    expect(wire.endpoints.at(-1)!.closed).toBe(true);
});

async function specialClient(role: 'headless' | 'connect', ownerShows: boolean, policy: 'ready' | 'off' | 'missing' = 'ready',
    relay?: ReturnType<typeof relayFixture>) {
    const wire = relay?.wire ?? link();
    const transport = relay?.transport ?? wire.transport;
    const config = relay?.config ?? network;
    const [owner, client] = await Promise.all([me(), me()]);
    const origin = 'https://login.example.org';
    const membership = { networkId: nonce(), ownerKey: owner.publicKey };
    const deliver = mock(() => {});
    const provider = {
        disabled: false, origin, accepts: () => false, start: () => false, verify: mock(async () => {}),
        register: mock(async (_secret: string, _network: string, _owner: string, _client: string, current: () => boolean) => {
            expect(current()).toBe(true);
            return deliver;
        })
    };
    const hosting = browser(transport, owner, { membership, network: config }, {
        browser: policy === 'ready' ? provider : undefined, connectDisabled: policy === 'off' || undefined
    });
    const clientFailed = mock(() => {});
    const saved = mock(async (_peer: Pair) => {});
    let text = '';
    const host = () => hosting.start(text || undefined);
    const special = () => pairTemporary(transport, client, config, text || undefined, {
        declaration: role === 'connect' ? { role, origin } : { role, name: 'Backup' },
        invite(value) { text = value; }, current: () => true, compare() {}, complete() {}, failed: clientFailed, paired: saved
    });
    const first = ownerShows ? await host() : await special();
    if (ownerShows) text = hosting.invite.mock.calls[0][0];
    const second = ownerShows ? await special() : await host();
    return {
        wire, hosting, client, provider, membership, deliver, saved, text, clientFailed,
        local: ownerShows ? first : second, remote: ownerShows ? second : first,
        [Symbol.dispose]() { first.stop(); second.stop(); }
    };
}

test.each([
    ['headless', 'owner'], ['headless', 'client'], ['connect', 'owner'], ['connect', 'client']
] as const)('the unified QR keeps %s permissions separate (%s shows QR)', async (role, issuer) => {
    using session = await specialClient(role, issuer === 'owner');
    const { wire, hosting, client, membership, provider, local, remote, deliver, saved, text } = session;
    await wire.handshake();
    expect(hosting.compare.mock.calls[0][1]).toMatchObject({
        kind: role === 'connect' ? 'connect' : 'backup', remote: { role }, key: client.publicKey
    });
    await local.accept!();
    await wire.drain();
    expectNoCredential(hosting);
    expect(provider.register).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    await remote.accept!();
    while (wire.queue.length && !saved.mock.calls.length) await wire.step();
    expect(deliver).not.toHaveBeenCalled();
    await wire.drain();
    wire.endpoints.at(-1)!.events.closed();
    const peer = saved.mock.calls[0][0];
    expect(text).not.toContain(peer.secret);
    expect(hosting.saveRequest).not.toHaveBeenCalled();
    expect(hosting.failed).not.toHaveBeenCalled();
    if (role === 'connect') {
        hosting.expectNoDevice();
        expect(peer).toEqual({ key: membership.ownerKey, secret: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect(provider.verify).toHaveBeenCalledWith(membership.networkId, membership.ownerKey, client.publicKey);
        expect(provider.register).toHaveBeenCalledWith(peer.secret, membership.networkId, membership.ownerKey,
            client.publicKey, expect.any(Function), provider.origin);
        expect(deliver).toHaveBeenCalledTimes(1);
    } else {
        expect(hosting.paired).toHaveBeenCalledWith(expect.objectContaining({
            ...membership, key: client.publicKey, kind: 'headless', name: 'Backup', secret: peer.secret, roster: true
        }));
        expect(provider.verify).not.toHaveBeenCalled();
        expect(provider.register).not.toHaveBeenCalled();
        expect(deliver).not.toHaveBeenCalled();
    }
});

test.each(['owner', 'browser'])('only a known opt-out sends a disabled refusal (%s shows QR)', async issuer => {
    for (const policy of ['off', 'missing'] as const) {
        using session = await specialClient('connect', issuer === 'owner', policy);
        const { wire, hosting, clientFailed, provider, saved } = session;
        await wire.handshake();
        if (policy === 'off') expect(clientFailed).toHaveBeenCalledWith('connect-disabled', undefined);
        else expect(clientFailed).not.toHaveBeenCalledWith('connect-disabled', undefined);
        wire.endpoints.forEach(({ events }) => events.closed());
        expect(hosting.failed).toHaveBeenCalledWith('different-network', 'connect');
        expect(hosting.compare).not.toHaveBeenCalled();
        hosting.expectNoDevice();
        expectNoCredential(hosting);
        expect(provider.register).not.toHaveBeenCalled();
        expect(saved).not.toHaveBeenCalled();
    }
});

test('disabling Connect during review cannot fall back to a normal Mesh pairing', async () => {
    using session = await specialClient('connect', false);
    const { wire, hosting, provider, local, remote, deliver, saved } = session;
    await wire.handshake();
    await remote.accept!();
    await wire.drain();
    provider.disabled = true;
    await local.accept!();
    await wire.drain();
    hosting.expectNoDevice();
    expectNoCredential(hosting);
    expect(provider.register).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    expect(hosting.failed).toHaveBeenCalledTimes(1);
});

async function reverseInvitation(showJoinCode: 'member' | 'owner') {
    const wire = link();
    const transport: PairTransport = {
        open: (...args) => ({ ...wire.transport.open(...args), deviceNames: true })
    };
    const [owner, applicant] = await Promise.all([me(), me()]);
    const membership = { networkId: nonce(), ownerKey: owner.publicKey };
    const joining = browser(transport, applicant, { name: 'Laptop', showJoinCode });
    const qr = await joining.start();
    const text = joining.invite.mock.calls[0][0];
    return { wire, transport, qr, joining, membership, owner, applicant, text };
}

async function reversePair() {
    const invitation = await reverseInvitation('owner');
    const { transport, owner, membership, text } = invitation;
    const inviting = browser(transport, owner, { name: 'Phone', membership });
    const scanner = await inviting.start(text);
    return { ...invitation, scanner, inviting };
}

test('the owner can scan a joining browser without reversing network ownership', async () => {
    const { wire, qr, scanner, joining, inviting, membership, owner, applicant, text } = await reversePair();
    try {
        expect(parseDeviceInvitation(text)).toMatchObject({ role: 'applicant', version: 'kwxj1' });
        expect(text).not.toContain(owner.publicKey);
        expect(text).not.toContain(membership.networkId);
        await wire.handshake();
        expect(joining.compare.mock.calls[0][0]).toEqual(inviting.compare.mock.calls[0][0]);
        await scanner.accept!();
        joining.expectNoDevice();
        inviting.expectNoDevice();
        await qr.accept!();
        await wire.drain();
        const local = inviting.devices.commit.mock.calls[0][0];
        const remote = joining.devices.commit.mock.calls[0][0];
        expect(local).toMatchObject({ ...membership, key: applicant.publicKey, roster: true });
        expect(remote).toMatchObject({ ...membership, key: owner.publicKey, roster: true, secret: local.secret });
        expect(text).not.toContain(local.secret);
        expect(inviting.saveRequest).not.toHaveBeenCalled();
        expect(joining.saveRequest).not.toHaveBeenCalled();
        expect(joining.paired).toHaveBeenCalledTimes(1);
    } finally { qr.stop(); scanner.stop(); }
});

test('a Join QR alone cannot bypass the owner comparison or commit after cancellation', async () => {
    const { wire, qr, scanner, joining, inviting } = await reversePair();
    try {
        await wire.handshake();
        await qr.accept!();
        // Cancel synchronously while the approval is being verified. The
        // closed session must reject the frame before dispatching it.
        const signedApproval = wire.step();
        joining.expectNoDevice();
        inviting.expectNoDevice();
        scanner.stop();
        await scanner.accept!();
        await expect(signedApproval).rejects.toThrow('closed');
        joining.expectNoDevice();
        inviting.expectNoDevice();
    } finally { qr.stop(); scanner.stop(); }
});

test('only an owner can scan a Join QR, only a detached device can display one', async () => {
    const { qr, scanner, text, membership, owner, applicant } = await reversePair();
    qr.stop(); scanner.stop();
    const { transport, endpoints } = link();
    await expect(browser(transport, applicant, {}).start(text)).rejects.toThrow();
    await expect(browser(transport, applicant, { membership }).start(text)).rejects.toThrow();
    await expect(browser(transport, owner, { membership, showJoinCode: 'owner' }).start()).rejects.toThrow();
    await expect(browser(transport, applicant, { membership, memberInvite: true }).start(text)).rejects.toThrow();
    const raw = JSON.parse(text)[1];
    expect(() => parseDeviceInvitation(JSON.stringify(['kwxj1', raw, nonce()]))).toThrow();
    expect(() => parseDeviceInvitation(JSON.stringify(['kwxj1', text]))).toThrow();
    expect(endpoints).toHaveLength(0);
});

test('a member scanning the applicant QR can only stage the same request after both confirmations', async () => {
    const { wire, transport, qr, joining, membership, applicant, text } = await reverseInvitation('member');
    const inviter = await me();
    const member = browser(transport, inviter, { memberInvite: true, membership, name: 'Phone' });
    try {
        const parsed = parseDeviceInvitation(text);
        expect(parsed).toMatchObject({ role: 'applicant', version: 'kwxjm1' });
        const scanner = await member.start(text);
        await wire.handshake();
        expect(joining.compare.mock.calls[0][0]).toBe(member.compare.mock.calls[0][0]);
        await scanner.accept!();
        await wire.drain();
        for (const side of [member, joining]) {
            expect(side.saveRequest).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
        await qr.accept!();
        while (wire.queue.length && !joining.saveRequest.mock.calls.length) await wire.step();
        for (const side of [member, joining]) expect(side.requested).not.toHaveBeenCalled();
        await wire.drain();
        wire.endpoints.at(-1)!.events.closed();
        expectStagedRequest(member, joining, {
            ...membership, inviterKey: inviter.publicKey, applicantKey: applicant.publicKey, applicantName: 'Laptop',
            expiresAt: parsed.expiry + requestLifetime
        }, text);
    } finally { member.cancel(); joining.cancel(); }
});

test('a cancelled member scan cannot submit a request on late confirmation', async () => {
    const { wire, transport, qr, joining, membership, text } = await reverseInvitation('member');
    const member = browser(transport, await me(), { memberInvite: true, membership });
    try {
        const scanner = await member.start(text);
        await wire.handshake();
        await qr.accept!();
        // Queue the approval before cancelling, then deliver it after stop.
        expect(wire.queue).toHaveLength(1);
        scanner.stop();
        await scanner.accept!();
        await expect(wire.step()).rejects.toThrow('closed');
        for (const side of [member, joining]) {
            expect(side.saveRequest).not.toHaveBeenCalled();
            expect(side.requested).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
    } finally { member.cancel(); joining.cancel(); }
});

test('a request QR requires a detached issuer and a non-owner member scanner', async () => {
    const { wire, transport, joining, membership, owner, text } = await reverseInvitation('member');
    const member = await me();
    const initial = wire.endpoints.length;
    try {
        for (const [identity, options, code] of [
            [owner, { membership }, text],
            [owner, { membership, memberInvite: true }, text],
            [member, {}, text],
            [member, { memberInvite: true }, text],
            [member, { membership, showJoinCode: 'member' }, undefined]
        ] as const) {
            const side = browser(transport, identity, options);
            await expect(side.start(code)).rejects.toThrow();
            expect(side.saveRequest).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
        expect(wire.endpoints).toHaveLength(initial);
    } finally { joining.cancel(); }
});

test('changing the request QR wrapper cannot promote it to direct owner enrollment', async () => {
    const { wire, transport, joining, membership, owner, text } = await reverseInvitation('member');
    const inviting = browser(transport, owner, { membership });
    try {
        await inviting.start(text.replace('kwxjm1', 'kwxj1'));
        await expect(wire.handshake()).rejects.toThrow('signature');
        for (const side of [inviting, joining]) {
            expect(side.compare).not.toHaveBeenCalled();
            expect(side.saveRequest).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
    } finally { inviting.cancel(); joining.cancel(); }
});

function pairingEvents() {
    return connectionLog.summary().split('\n').slice(1).map(row => JSON.parse(row).event);
}

function relayFixture() {
    connectionLog.clear();
    const wire = link();
    const ready = Promise.withResolvers<void>();
    const grant = createTurnGrant({
        kind: 'keewebx', url: 'turns:turn.example.org:443?transport=tcp',
        username: 'synthetic-username', credential: 'synthetic-credential', expiresAt: Date.now() + 120_000
    });
    const transport: PairTransport = {
        open(route, events, mode) {
            const channel = wire.transport.open(route, events, mode);
            if (wire.endpoints.filter(side => side.address.turn).length === 2) ready.resolve();
            return channel;
        }
    };
    const config = { ...network, requestRelay: mock(async () => grant) };
    return {
        config, transport, wire,
        async failDirect() {
            expect(config.requestRelay).not.toHaveBeenCalled();
            // Ignore passive retry rooms without a remote description.
            const peers = wire.endpoints.filter(side => side.address.room === wire.endpoints[0].address.room);
            expect(peers).toHaveLength(2);
            for (const side of peers) {
                side.events.negotiating!();
                side.events.unreachable!('peer');
            }
            await ready.promise;
            expect(config.requestRelay).toHaveBeenCalledTimes(2);
        },
        [Symbol.dispose]() { grant.revoke(); connectionLog.clear(); }
    };
}

test.each(['owner', 'browser'])('a Connect QR uses the Mesh fallback and still requires both approvals (%s shows QR)',
    async issuer => {
        using relay = relayFixture();
        using session = await specialClient('connect', issuer === 'owner', 'ready', relay);
        const { wire, hosting, local, remote, provider, saved, client } = session;
        await relay.failDirect();
        expect(hosting.compare).not.toHaveBeenCalled();
        await wire.handshake();
        expect(pairingEvents()).toContain('pair.turn_connected');
        expect(hosting.compare.mock.calls[0][1]).toMatchObject({ kind: 'connect', key: client.publicKey });
        await local.accept!();
        await wire.drain();
        expect(provider.register).not.toHaveBeenCalled();
        expect(saved).not.toHaveBeenCalled();
        await remote.accept!();
        await wire.drain();
        wire.endpoints.at(-1)!.events.closed();
        expect(provider.register).toHaveBeenCalledTimes(1);
        expect(saved).toHaveBeenCalledTimes(1);
        hosting.expectNoDevice();
    });

test('pairing logs distinguish a TURN grant from a connected channel and never copy invitation material', async () => {
    using relay = relayFixture();
    const { wire, config, transport } = relay;
    const [owner, applicant] = await Promise.all([me(), me()]);
    const inviting = browser(transport, owner, { network: config, membership: { networkId: nonce(), ownerKey: owner.publicKey } });
    const joining = browser(transport, applicant, { network: config });
    try {
        await inviting.start();
        const text = inviting.invite.mock.calls[0][0];
        await joining.start(text);
        expect(pairingEvents()).toEqual(['pair.inviting', 'pair.fallback_allowed', 'pair.joining', 'pair.fallback_allowed']);
        await relay.failDirect();
        expect(inviting.verifying).not.toHaveBeenCalled();
        expect(joining.verifying).not.toHaveBeenCalled();
        expect(pairingEvents().slice(4)).toEqual([
            'pair.negotiating', 'pair.turn_requested', 'pair.negotiating', 'pair.turn_requested',
            'pair.turn_ready', 'pair.turn_ready'
        ]);
        await wire.handshake();
        expect(inviting.verifying).toHaveBeenCalledTimes(1);
        expect(joining.verifying).toHaveBeenCalledTimes(1);
        expect(pairingEvents().slice(-4)).toEqual(['pair.turn_connected', 'pair.turn_connected', 'pair.compare', 'pair.compare']);
        const output = connectionLog.summary();
        for (const value of [text, inviting.compare.mock.calls[0][0], 'synthetic-', 'example.org', owner.publicKey]) {
            expect(output).not.toContain(value);
        }
    } finally { inviting.cancel(); joining.cancel(); }
});

async function memberInvite(names = true) {
    const wire = link();
    const transport: PairTransport = {
        open: (...args) => ({ ...wire.transport.open(...args), deviceNames: names, liveCatalog: true })
    };
    const [owner, inviter, applicant] = await Promise.all([me(), me(), me()]);
    const membership = { networkId: nonce(), ownerKey: owner.publicKey };
    const member = browser(transport, inviter, { memberInvite: true, membership, name: 'Inviter' });
    const issuer = await member.start();
    const text = member.invite.mock.calls[0][0];
    const parsed = parseDeviceInvitation(text);
    if (parsed.version !== 'kwxm1') throw Error('expected member invitation');
    return { wire, transport, membership, owner, inviter, applicant, member, issuer, text, parsed };
}

test('member and applicant stage the same request and report it only after mutual receipts', async () => {
    const { wire, transport, membership, inviter, applicant, member, issuer, text, parsed } = await memberInvite();
    const joining = browser(transport, applicant, { name: '  Mobile  ' });
    try {
        await joining.start(text);
        await wire.handshake();
        expect(member.compare.mock.calls[0][0]).toBe(joining.compare.mock.calls[0][0]);
        expect(member.verifying).toHaveBeenCalledTimes(1);
        expect(joining.verifying).toHaveBeenCalledTimes(1);
        expect(member.saveRequest).not.toHaveBeenCalled();
        expect(joining.saveRequest).not.toHaveBeenCalled();
        await issuer.accept!();
        while (wire.queue.length && !member.saveRequest.mock.calls.length) await wire.step();
        expect(member.requested).not.toHaveBeenCalled();
        expect(joining.requested).not.toHaveBeenCalled();
        await wire.drain();
        wire.endpoints.at(-1)!.events.closed();
        expectStagedRequest(member, joining, {
            ...membership, inviterKey: inviter.publicKey, applicantKey: applicant.publicKey, applicantName: 'Mobile',
            expiresAt: parsed.expiry + requestLifetime
        }, text);
    } finally { member.cancel(); joining.cancel(); }
});

test('an owner invitation still adds the device without staging a member request', async () => {
    const wire = link();
    const [owner, applicant] = await Promise.all([me(), me()]);
    const membership = { networkId: nonce(), ownerKey: owner.publicKey };
    const inviting = browser(wire.transport, owner, { membership });
    const joining = browser(wire.transport, applicant, {});
    try {
        const issuer = await inviting.start();
        const text = inviting.invite.mock.calls[0][0];
        expect(parseDeviceInvitation(text).version).toBe('kwx3');
        await joining.start(text);
        await wire.handshake();
        await issuer.accept!();
        await wire.drain();
        wire.endpoints.at(-1)!.events.closed();
        for (const [side, peer] of [[inviting, applicant], [joining, owner]] as const) {
            expect(side.paired).toHaveBeenCalledWith(expect.objectContaining({ ...membership, key: peer.publicKey, roster: true }));
            expect(side.saveRequest).not.toHaveBeenCalled();
            expect(side.requested).not.toHaveBeenCalled();
            expect(side.failed).not.toHaveBeenCalled();
        }
    } finally { inviting.cancel(); joining.cancel(); }
});

test.each(['network', 'owner', 'bare'])('the member handshake binds the intended target (%s)', async change => {
    const { wire, transport, member, applicant, text, parsed } = await memberInvite();
    const joining = browser(transport, applicant, {});
    const tampered = change === 'network' ? text.replace(parsed.networkId, nonce()) :
        change === 'owner' ? text.replace(parsed.ownerKey, (await me()).publicKey) : parsed.invitation;
    try {
        await joining.start(tampered);
        await expect(wire.handshake()).rejects.toThrow('signature');
        for (const side of [member, joining]) {
            expect(side.compare).not.toHaveBeenCalled();
            expect(side.saveRequest).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
    } finally { member.cancel(); joining.cancel(); }
});

test('only members can issue requests and only detached browsers can scan them', async () => {
    const { wire, transport, member, owner, applicant, membership, text, parsed } = await memberInvite();
    const initial = wire.endpoints.length;
    try {
        for (const [identity, options, code] of [
            [owner, { memberInvite: true, membership }, undefined],
            [applicant, { memberInvite: true }, undefined],
            [applicant, { memberInvite: true, membership }, parsed.invitation],
            [applicant, { membership }, text],
            [applicant, { membership: undefined }, text],
            [owner, {}, text]
        ] as const) {
            const side = browser(transport, identity, options);
            await expect(side.start(code)).rejects.toThrow();
            expect(side.saveRequest).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
        expect(wire.endpoints).toHaveLength(initial);
    } finally { member.cancel(); }
});

test('a Headless approval in the request scope cannot trigger a browser join', async () => {
    const wire = link();
    const transport: PairTransport = {
        open: (...args) => ({ ...wire.transport.open(...args), deviceNames: true, liveCatalog: true })
    };
    const [owner, node, applicant] = await Promise.all([me(), me(), me()]);
    const target = ['kwxm1', nonce(), owner.publicKey];
    const joining = browser(transport, applicant, {});
    const nodeSaved = mock(async () => {});
    let text = '';
    const issuer = await pair(transport, node, JSON.stringify(target), network, undefined, {
        role: 'headless', deviceName: 'Node', current: () => true, paired: nodeSaved,
        invite(inner) { text = JSON.stringify([...target, parseDeviceInvitation(inner).expiry, inner]); },
        compare() {}, failed() {}, complete() {}
    });
    try {
        await joining.start(text);
        await wire.handshake();
        await issuer.accept!();
        await wire.drain();
        expect(joining.failed).toHaveBeenCalledWith('interrupted');
        expect(nodeSaved).not.toHaveBeenCalled();
        expect(joining.saveRequest).not.toHaveBeenCalled();
        expect(joining.requested).not.toHaveBeenCalled();
        joining.expectNoDevice();
    } finally { issuer.stop(); joining.cancel(); }
});

test.each(['no-name', 'storage', 'cancel'])('incomplete request never reports admission (%s)', async action => {
    const { wire, transport, member, issuer, applicant, text } = await memberInvite(action !== 'no-name');
    const joining = browser(transport, applicant, {
        async saveRequest() {
            if (action === 'storage') throw Error('write failed');
        }
    });
    try {
        const scanner = await joining.start(text);
        await wire.handshake();
        if (action === 'cancel') scanner.stop();
        await issuer.accept!();
        if (action === 'storage') {
            // A receipt queued by the inviter reaches the closed scanner.
            await expect(wire.drain()).rejects.toThrow('closed');
            expect(joining.saveRequest).toHaveBeenCalledTimes(1);
            expect(joining.failed).toHaveBeenCalledWith('interrupted');
        } else {
            await wire.drain();
            expect(joining.saveRequest).not.toHaveBeenCalled();
        }
        for (const side of [member, joining]) {
            expect(side.requested).not.toHaveBeenCalled();
            side.expectNoDevice();
        }
    } finally { member.cancel(); joining.cancel(); }
});

// Exercise the actual pairing protocol with an in-memory device directory.
// Neither side has an app model, vault, catalog or sharing service.
async function legacyInvitation(role: 'headless' | 'browser') {
    const wire = link();
    // Pairing identifies Headless only when both channels negotiate a live catalog.
    const transport: PairTransport = {
        open: (...args) => ({ ...wire.transport.open(...args), liveCatalog: true })
    };
    const nodeSaved = mock(async () => {});
    let invite = '';
    const node = await me();
    const issuer = await pair(transport, node, 'device', network, undefined, {
        role, current: () => true, invite(text) { invite = text; },
        compare() {}, paired: nodeSaved, failed() {}, complete() {}
    });
    return { wire, transport, nodeSaved, invite, issuer, key: node.publicKey };
}

test.each([
    ['browser', 'owner', 'different-network'],
    ['browser', 'legacy', 'interrupted'],
    ['headless', 'owner', undefined]
] as const)('Headless setup checks a legacy %s invitation (%s scanner)', async (role, mode, failure) => {
    const { wire, transport, nodeSaved, invite, issuer, key } = await legacyInvitation(role);
    const owner = await me();
    const membership = mode === 'owner' ? { networkId: nonce(), ownerKey: owner.publicKey } : undefined;
    const scanner = browser(transport, owner, { membership, expectHeadless: true });
    try {
        expect(parseDeviceInvitation(invite).version).toBe('kwx2');
        await scanner.start(invite);
        await wire.handshake();
        await issuer.accept!();
        await wire.drain();
        if (failure) {
            expect(scanner.failed).toHaveBeenCalledWith(failure);
            scanner.expectNoDevice();
            expect(nodeSaved).not.toHaveBeenCalled();
        } else {
            wire.endpoints.at(-1)!.events.closed();
            expect(scanner.paired).toHaveBeenCalledWith(expect.objectContaining({ key, kind: 'headless' }));
            expect(nodeSaved).toHaveBeenCalledTimes(1);
        }
    } finally { scanner.cancel(); issuer.stop(); }
});

test.each(['resume', 'cancel', 'changed'])(
    'a replacement waits after each read and the confirmation before join (%s)', async action => {
        const { wire, transport, nodeSaved, invite, issuer, key } = await legacyInvitation('headless');
        let old = { key, secret: 'old', name: 'Old alias' };
        const steps: string[] = [];
        const find = async () => {
            steps.push(page.hidden ? 'hidden read' : 'read');
            hide(true);
            return old;
        };
        const commit = mock(async (device: Device) => device);
        const failed = mock(() => {});
        const paired = mock(() => {});
        let waiting = Promise.withResolvers<void>();
        const attempt = devicePairing({
            transport, network, name: 'Browser', active: () => true,
            identity: me, devices: { find, commit }, installed() {}, ended() {}
        }, {
            invite() {}, current: () => true, compare() {}, paired, failed,
            awaitingForeground() { waiting.resolve(); },
            async confirmReplacement() {
                steps.push(page.hidden ? 'hidden prompt' : 'prompt');
                hide(true);
                return true;
            }
        });
        try {
            const scanner = await attempt.start(invite);
            await wire.handshake();
            await issuer.accept!();
            const approval = wire.step();
            const expected: string[] = [];
            for (const step of ['read', 'prompt', 'read']) {
                await Promise.race([waiting.promise, approval]);
                expect(failed).not.toHaveBeenCalled();
                expect(page.hidden).toBe(true);
                expected.push(step);
                expect(steps).toEqual(expected);
                expect(wire.queue).toHaveLength(0);
                expect(commit).not.toHaveBeenCalled();
                if (step === 'prompt' && action === 'changed') old = { ...old, secret: 'other tab' };
                if (step === 'prompt' && action === 'cancel') {
                    scanner.stop();
                    break;
                }
                waiting = Promise.withResolvers<void>();
                hide(false);
            }
            await approval;
            await wire.drain();
            if (action === 'resume') wire.endpoints.at(-1)!.events.closed();
            const count = action === 'resume' ? 1 : 0;
            expect(nodeSaved).toHaveBeenCalledTimes(count);
            expect(commit).toHaveBeenCalledTimes(count);
            expect(paired).toHaveBeenCalledTimes(count);
            if (action === 'changed') expect(failed).toHaveBeenCalledWith('changed');
            else expect(failed).not.toHaveBeenCalled();
        } finally {
            attempt.cancel();
            issuer.stop();
            hide(false);
        }
    });

test.each(['resume', 'stop', 'lock', 'disconnect'])(
    'a scanner holds approval until foreground and handles %s', async action => {
        const { wire, transport, nodeSaved, invite, issuer } = await legacyInvitation('headless');
        let active = true;
        const find = mock(async () => undefined);
        const commit = mock(async (device: Device) => device);
        const paired = mock(() => {});
        const failed = mock(() => {});
        const ended = mock(() => {});
        const waiting = Promise.withResolvers<void>();
        const attempt = devicePairing({
            transport, network, name: 'Browser', active: () => active,
            identity: me, devices: { find, commit }, installed() {}, ended
        }, {
            invite() {}, current: () => true, compare() {}, paired, failed,
            awaitingForeground: waiting.resolve
        });
        try {
            const scanner = await attempt.start(invite);
            await wire.handshake();
            hide(true);
            await issuer.accept!();
            const approval = wire.step();
            await Promise.race([waiting.promise, approval]);
            expect(failed).not.toHaveBeenCalled();
            expect(find).not.toHaveBeenCalled();
            expect(wire.queue).toHaveLength(0);
            if (action === 'stop') scanner.stop();
            if (action === 'lock') active = false;
            if (action === 'disconnect') wire.endpoints.at(-1)!.events.closed();
            hide(false);
            await approval;
            await wire.drain();
            if (action === 'resume') wire.endpoints.at(-1)!.events.closed();
            const count = action === 'resume' ? 1 : 0;
            expect(find).toHaveBeenCalledTimes(count);
            expect(nodeSaved).toHaveBeenCalledTimes(count);
            expect(commit).toHaveBeenCalledTimes(count);
            expect(paired).toHaveBeenCalledTimes(count);
            expect(failed).toHaveBeenCalledTimes(action === 'lock' || action === 'disconnect' ? 1 : 0);
            expect(ended).toHaveBeenCalledTimes(1);
        } finally {
            attempt.cancel();
            issuer.stop();
            hide(false);
        }
    });
