import { expect, mock, setSystemTime, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import type { PairTransport } from '@keewebx/p2p';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { runJoinChannel } from '../join-channel';
import type { JoinRequest } from '../join-request';

// Use the actual signed session and exchange on an in-memory, ordered wire.
// No roster, vault, browser storage or live discovery service participates.
async function fixture(approve = true) {
    const [owner, inviter, applicant] = await Promise.all([me(), me(), me()]);
    const request: JoinRequest = {
        ownerKey: owner.publicKey, inviterKey: inviter.publicKey, applicantKey: applicant.publicKey,
        networkId: nonce(), secret: nonce(), applicantName: 'Phone', expiresAt: Date.now() + 60_000
    };
    const wire = link();
    const opened = Promise.withResolvers<void>();
    const frames: string[][] = [];
    function disconnect() {
        for (const { events } of wire.endpoints) events.closed();
    }
    const dispatch = mock((_kind: string) => {});
    const transport: PairTransport = {
        open(...args) {
            const channel = wire.transport.open(...args);
            if (wire.endpoints.length === 2) opened.resolve();
            return {
                ...channel,
                async send(frame, bytes, authorize) {
                    if (frame[0] === 'data') dispatch(frame[3]);
                    await authorize?.();
                    if (frame[0] === 'data') frames.push(frame.slice(3));
                    await channel.send(frame, bytes);
                }
            };
        }
    };
    const controller = new AbortController();
    const options = { transport, network, request, current: () => true, signal: controller.signal };
    const secret = nonce();
    const commit = mock(async () => secret);
    const receive = mock(async (_result?: { secret: string; name: string }) => {});
    const sender = { ...options, identity: owner, name: 'Desktop', owner: { approve, commit } };
    const recipient = { ...options, identity: applicant, name: 'Phone', receive };

    async function exchange(run = () => wire.handshake()) {
        const sending = runJoinChannel(sender);
        const receiving = runJoinChannel(recipient);
        const done = Promise.allSettled([sending, receiving]);
        try {
            await Promise.race([opened.promise, sending, receiving]);
            await run();
            // The test wire closes only its own side. Deliver the remote
            // close separately so a premature owner close cannot go unnoticed.
            await receiving;
            const remaining = wire.endpoints.filter(endpoint => !endpoint.closed);
            expect(remaining).toHaveLength(1);
            remaining[0].events.closed();
            await sending;
        } finally {
            controller.abort();
            await done;
        }
    }
    return { exchange, wire, dispatch, disconnect, frames, request, sender, recipient,
        commit, receive, secret, inviter, controller };
}

test('only an authenticated applicant triggers the approved write, then both sides wait for storage', async () => {
    const { exchange, wire, frames, request, sender, receive, commit, secret } = await fixture();
    const saved = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    receive.mockImplementationOnce(async () => { saving.resolve(); await saved.promise; });
    await exchange(async () => {
        expect(commit).not.toHaveBeenCalled();
        expect(wire.endpoints[0].address).toEqual(wire.endpoints[1].address);
        const address = JSON.stringify(wire.endpoints[0].address);
        for (const field of Object.values(request)) expect(address).not.toContain(String(field));
        const handshake = wire.handshake();
        await Promise.race([handshake, saving.promise]);
        expect(commit).toHaveBeenCalledTimes(1);
        expect(receive).toHaveBeenCalledWith({ secret, name: sender.name });
        expect(frames).toEqual([['join'], ['approved', secret, sender.name]]);
        saved.resolve();
        await handshake;
    });
    expect(frames.slice(2)).toEqual([['receipt'], ['end']]);
    expect(receive).toHaveBeenCalledTimes(1);
    expect(wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
});

test('an applicant requiring a relay never opens a direct room without a local provider', async () => {
    const { recipient, receive, controller } = await fixture();
    const open = mock((): never => { throw Error('unexpected discovery'); });
    try {
        await expect(runJoinChannel({ ...recipient, transport: { open }, network: { ...network, relayOnly: true } }))
            .rejects.toThrow();
        expect(open).not.toHaveBeenCalled();
        expect(receive).not.toHaveBeenCalled();
    } finally { controller.abort(); }
});

test('a declined request delivers only the decision and never creates a device', async () => {
    const { exchange, frames, commit, receive } = await fixture(false);
    await exchange();
    expect(commit).not.toHaveBeenCalled();
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive).toHaveBeenCalledWith(undefined);
    expect(frames).toEqual([['join'], ['declined'], ['receipt'], ['end']]);
});

test('invalid requests, stale decisions, wrong roles and cancelled attempts cannot open discovery', async () => {
    const { sender, recipient, request, wire, inviter, controller } = await fixture();
    for (const invalid of [
        { ...sender, identity: inviter },
        { ...recipient, identity: inviter },
        { ...sender, receive: recipient.receive },
        { ...recipient, receive: undefined },
        { ...sender, current: () => false },
        { ...sender, name: '  ' },
        { ...recipient, request: { ...request, expiresAt: Date.now() } },
        { ...sender, request: { ...request, inviterKey: request.ownerKey } },
        { ...recipient, request: { ...request, secret: '' } }
    ]) await expect(runJoinChannel(invalid)).rejects.toThrow();
    controller.abort();
    await expect(runJoinChannel(sender)).rejects.toThrow();
    expect(wire.endpoints).toHaveLength(0);
});

test('another invitation with the same temporary secret cannot use this room', async () => {
    const { exchange, wire, request, recipient, commit, disconnect } = await fixture();
    recipient.request = { ...request, networkId: nonce() };
    await expect(exchange(async () => {
        expect(wire.endpoints[0].address.room).not.toBe(wire.endpoints[1].address.room);
        disconnect();
    })).rejects.toThrow('link closed');
    expect(commit).not.toHaveBeenCalled();
});

test('the inviter cannot finish admission by presenting the applicant’s public key', async () => {
    const { exchange, recipient, inviter, commit, receive } = await fixture();
    recipient.identity = { publicKey: recipient.identity.publicKey, sign: inviter.sign };
    await expect(exchange()).rejects.toThrow('signature');
    expect(commit).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
});

test.each(['storage error', 'temporary secret', 'network id', 'invalid secret', 'cancelled', 'stale'])(
    'owner cannot send an approval after %s', async failure => {
        const { exchange, sender, commit, receive, frames, controller, request, secret } = await fixture();
        let current = true;
        sender.current = () => current;
        commit.mockImplementationOnce(async () => {
            if (failure === 'storage error') throw Error('storage error');
            if (failure === 'temporary secret') return request.secret;
            if (failure === 'network id') return request.networkId;
            if (failure === 'invalid secret') return 'invalid';
            if (failure === 'cancelled') controller.abort();
            if (failure === 'stale') current = false;
            return secret;
        });
        await expect(exchange()).rejects.toThrow();
        expect(commit).toHaveBeenCalledTimes(1);
        expect(receive).not.toHaveBeenCalled();
        expect(frames).toEqual([['join']]);
    });

test('a failed applicant write cannot acknowledge admission or finish the exchange', async () => {
    const { exchange, receive, frames } = await fixture();
    receive.mockImplementationOnce(async () => { throw Error('storage error'); });
    await expect(exchange()).rejects.toThrow('storage error');
    expect(frames.map(([kind]) => kind)).toEqual(['join', 'approved']);
});

test('expiry while an approval is buffered prevents its dispatch', async () => {
    const { exchange, dispatch, frames, request, receive } = await fixture();
    dispatch.mockImplementation(kind => {
        if (kind === 'approved') setSystemTime(request.expiresAt);
    });
    try {
        await expect(exchange()).rejects.toThrow('join expired');
    } finally { setSystemTime(); }
    expect(frames).toEqual([['join']]);
    expect(receive).not.toHaveBeenCalled();
});

test('disconnecting after both saves but before the receipt leaves delivery incomplete', async () => {
    const { exchange, dispatch, disconnect, frames, receive, commit } = await fixture();
    dispatch.mockImplementation(kind => {
        if (kind === 'receipt') disconnect();
    });
    await expect(exchange()).rejects.toThrow('closed');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(receive).toHaveBeenCalledTimes(1);
    expect(frames.map(([kind]) => kind)).toEqual(['join', 'approved']);
});
