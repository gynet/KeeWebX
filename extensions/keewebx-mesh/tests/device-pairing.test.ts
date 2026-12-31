import { afterAll, expect, mock, test } from 'bun:test';
import { nonce, type Identity } from '@keewebx/crypto';
import { pair } from '@keewebx/p2p/pairing';
import { createTurnGrant, type Network, type PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { connectionLog } from '../connection-log';
import { devicePairing } from '../device-pairing';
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

function browser(transport: PairTransport, identity: Identity, options: Partial<MemberInvitationHost> &
        { network?: Network; showJoinCode?: 'member' | 'owner'; expectHeadless?: boolean }) {
    const devices = { find: mock(async () => undefined), commit: mock(async (device: Device) => device) };
    const installed = mock(() => {});
    const events = {
        showJoinCode: options.showJoinCode, expectHeadless: options.expectHeadless,
        current: () => true, invite: mock((_text: string) => {}), compare: mock((_code: string) => {}),
        verifying: mock(() => {}), paired: mock(() => {}), requested: mock(() => {}), failed: mock(() => {})
    };
    const saveRequest = mock(async (request: JoinRequest, current: () => boolean) => {
        expect(current()).toBe(true);
        await options.saveRequest?.(request, current);
    });
    const attempt = devicePairing({
        transport, network, name: 'Browser', membership: {}, ...options, saveRequest,
        active: () => true, identity: async () => identity, devices, installed, ended() {}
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
        const signedApproval = wire.step();
        await Bun.sleep(5);
        joining.expectNoDevice();
        inviting.expectNoDevice();
        scanner.stop();
        await scanner.accept!();
        await signedApproval;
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
        const approval = wire.step();
        await Bun.sleep(5);
        scanner.stop();
        await scanner.accept!();
        await approval;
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

test('pairing logs distinguish a TURN grant from a connected channel and never copy invitation material', async () => {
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
    const [owner, applicant] = await Promise.all([me(), me()]);
    const inviting = browser(transport, owner, { network: config, membership: { networkId: nonce(), ownerKey: owner.publicKey } });
    const joining = browser(transport, applicant, { network: config });
    try {
        await inviting.start();
        const text = inviting.invite.mock.calls[0][0];
        await joining.start(text);
        expect(pairingEvents()).toEqual(['pair.inviting', 'pair.fallback_allowed', 'pair.joining', 'pair.fallback_allowed']);
        expect(config.requestRelay).not.toHaveBeenCalled();
        for (const side of [wire.endpoints[0], wire.endpoints[2]]) {
            side.events.negotiating!();
            side.events.unreachable!('peer');
        }
        await ready.promise;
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
    } finally { inviting.cancel(); joining.cancel(); grant.revoke(); connectionLog.clear(); }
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
