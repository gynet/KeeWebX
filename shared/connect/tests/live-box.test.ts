import { expect, spyOn, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { issueFillGrant } from '../src/mesh/delegation';
import { verifyReply } from '../src/mesh/headless';
import { replyBytes } from '../src/mesh/live-request';
import { makeReply, makeRequest, verifyRequest, type LiveReply } from '../src/mesh/live-box';

const origin = 'https://login.example.test:8443';
const login = { username: 'synthetic@example.test', password: 'fixture-🧪-only\u0000' };
const device = () => generateIdentity().then(identity);
const changed = (text: string) => (text[0] === '0' ? '1' : '0') + text.slice(1);

async function setup(ttl = 120_000) {
    const [owner, member, client, node] = await Promise.all([device(), device(), device(), device()]);
    const link = {
        networkId: nonce(), admission: nonce(), ownerKey: owner.publicKey, clientKey: client.publicKey,
        origin, secret: nonce()
    };
    const grant = await issueFillGrant(owner, link, {
        nodeKey: node.publicKey, memberKey: member.publicKey, vaultId: nonce(), rosterSignature: nonce() + nonce()
    }, ttl);
    const pending = await makeRequest(grant, client, origin);
    return { grant, member, client, node, ...pending };
}

test('only the requester opens the fresh signed member reply once', async () => {
    const { member, client, grant, request, open } = await setup();
    await verifyRequest(grant, request);
    const reply = await makeReply(grant, member, origin, request, login);
    const wire = JSON.stringify([request, reply]);
    for (const privateField of [origin, login.username, 'fixture-', grant.vaultId]) {
        expect(wire).not.toContain(privateField);
    }
    expect(request.expires).toBeLessThanOrEqual(Date.now() + 60_000);
    const second = await makeRequest(grant, client, origin);
    expect(second.request.publicKey).not.toBe(request.publicKey);
    await expect(second.open(reply)).rejects.toThrow();
    const accepted = open(reply);
    await expect(open(reply)).rejects.toThrow();
    expect(await accepted).toEqual(login);
    await expect(open(reply)).rejects.toThrow();
});

test('denial is authenticated and encrypted at the same length as a typical fill', async () => {
    const { member, grant, request, open } = await setup();
    const fill = await makeReply(grant, member, origin, request, login);
    const denial = await makeReply(grant, member, origin, request, null);
    expect(denial.publicKey).not.toBe(fill.publicKey);
    expect(denial.nonce).not.toBe(fill.nonce);
    expect(denial.ciphertext.length).toBe(fill.ciphertext.length);
    expect(await open(denial)).toBeNull();
});

test('the authenticated node cannot substitute for either signer or choose another site', async () => {
    const { member, client, node, grant, request, close } = await setup();
    try {
        await expect(makeRequest(grant, node, origin)).rejects.toThrow();
        await expect(makeReply(grant, node, origin, request, login)).rejects.toThrow();
        for (const site of ['https://login.example.test', 'https://sub.login.example.test:8443', origin + '/path']) {
            await expect(makeRequest(grant, client, site)).rejects.toThrow();
            await expect(makeReply(grant, member, site, request, login)).rejects.toThrow();
        }
        const extra = { ...login, otp: 'synthetic' };
        await expect(makeReply(grant, member, origin, request, extra)).rejects.toThrow();
    } finally { close(); }
});

test('client signatures bind one owner grant, request, expiry and disposable key', async () => {
    const { member, grant, request, close } = await setup();
    try {
        for (const patch of [{ id: nonce() }, { signature: changed(grant.signature) }, { site: nonce() }]) {
            await expect(verifyRequest({ ...grant, ...patch }, request)).rejects.toThrow();
        }
        for (const patch of [{ id: nonce() }, { expires: request.expires - 1 }, { expires: grant.expires },
            { publicKey: nonce() }, { signature: changed(request.signature) }, { origin }]) {
            const message = { ...request, ...patch };
            await expect(verifyRequest(grant, message)).rejects.toThrow();
            await expect(makeReply(grant, member, origin, message, login)).rejects.toThrow();
        }
    } finally { close(); }
});

test('reply substitution, tampering and unexpected fields consume the pending request', async () => {
    for (const key of ['publicKey', 'nonce', 'signature', 'ciphertext', 'extra'] as const) {
        const { member, grant, request, open } = await setup();
        const reply = await makeReply(grant, member, origin, request, login);
        const bad: LiveReply = { ...reply, [key]: key === 'extra' ? origin : changed(reply[key]) };
        await expect(open(bad)).rejects.toThrow();
        await expect(open(reply)).rejects.toThrow();
    }
});

test('a closed companion cannot release a login while signature verification is pending', async () => {
    const { member, grant, request, open, close } = await setup();
    const reply = await makeReply(grant, member, origin, request, login);
    const result = open(reply);
    close();
    await expect(result).rejects.toThrow();
});

test('requests expire at the earlier of grant expiry and one minute', async () => {
    const { member, grant, request, open, close } = await setup(15_000);
    expect(request.expires).toBe(grant.expires);
    const reply = await makeReply(grant, member, origin, request, login);
    const clock = spyOn(Date, 'now').mockReturnValue(request.expires);
    try {
        await expect(verifyRequest(grant, request)).rejects.toThrow();
        await expect(makeReply(grant, member, origin, request, login)).rejects.toThrow();
        await expect(verifyReply(grant, request, reply)).rejects.toThrow();
        await expect(open(reply)).rejects.toThrow();
    } finally {
        clock.mockRestore();
        close();
    }
});

test('a blind relay forwards only the verified snapshot for this recipient and request', async () => {
    const { client, member, grant, request, open, close } = await setup();
    const next = await makeRequest(grant, client, origin);
    try {
        const reply = await makeReply(grant, member, origin, request, login);
        const packet = { ...reply };
        const forwarding = verifyReply(grant, request, packet);
        packet.ciphertext = changed(packet.ciphertext);
        const checked = await forwarding;
        expect(checked).toEqual(reply);
        expect(Object.isFrozen(checked)).toBe(true);
        await expect(verifyReply(grant, request, packet)).rejects.toThrow();
        await expect(verifyReply(grant, next.request, reply)).rejects.toThrow();
        await expect(verifyReply({ ...grant, id: nonce() }, request, reply)).rejects.toThrow();
        expect(await open(checked)).toEqual(login);
    } finally {
        close();
        next.close();
    }
});

test('even member-signed replies cannot smuggle fields or noncanonical data through Headless', async () => {
    const { member, grant, request, close } = await setup();
    try {
        const reply = await makeReply(grant, member, origin, request, null);
        expect(await verifyReply(grant, request, reply)).toEqual(reply);
        for (const patch of [
            { database: 'synthetic' }, { password: login.password }, { publicKey: 'x'.repeat(64) },
            { nonce: 'a'.repeat(47) }, { nonce: 'B'.repeat(48) },
            { ciphertext: 'x'.repeat(reply.ciphertext.length) }, { ciphertext: 'a'.repeat(32) },
            { ciphertext: reply.ciphertext.slice(1) }, { ciphertext: 'a'.repeat(65 * 2048 + 32) }
        ]) {
            const packet = { ...reply, ...patch };
            packet.signature = await member.sign(replyBytes(grant, request, packet));
            await expect(verifyReply(grant, request, packet)).rejects.toThrow();
        }
        const accessor = { ...reply, get nonce(): string { throw Error('Do not read a getter'); } };
        await expect(verifyReply(grant, request, accessor)).rejects.toThrow('unexpected Connect fields');
    } finally { close(); }
});
