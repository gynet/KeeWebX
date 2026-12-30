import { expect, spyOn, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { openLogin, querySeed, sealLogin } from '../src/mesh/seal';
import { maxQueryMs, toSealed } from '../src/mesh/ticket';

const login = { username: 'demo@example.test', password: 'synthetic-🧪-only\u0000' };
const key = async () => (await identity(await generateIdentity())).publicKey;

async function setup() {
    const [ownerKey, clientKey, nodeKey] = await Promise.all([key(), key(), key()]);
    const scope = { ownerKey, clientKey, networkId: nonce(), admission: nonce() };
    const link = { ...scope, origin: 'https://login.example.test:9443', secret: nonce() };
    const target = { ...scope, nodeKey, sourceId: nonce(), head: nonce() };
    const ticket = await sealLogin(link, { ...link, ...target }, login, 60_000);
    return { link, target, nodeKey, ticket, sealed: await toSealed(ticket) };
}

test('the node receives ciphertext and a scoped rendezvous, the client receives no backup identifiers', async () => {
    const { link, nodeKey, ticket, sealed } = await setup();
    expect(ticket.routeSeed).toBe(await querySeed(link, nodeKey));
    const wire = JSON.stringify(ticket);
    for (const field of [login.username, 'synthetic-', link.secret, link.origin]) expect(wire).not.toContain(field);
    expect(Object.keys(sealed).sort()).toEqual(['binding', 'ciphertext', 'expires', 'id', 'issued']);
    expect(await openLogin(link, nodeKey, sealed)).toEqual(login);
    await expect(openLogin({ ...link, secret: ticket.routeSeed }, nodeKey, sealed)).rejects.toThrow();
});

test('repeated grants use independent keys and IVs while hiding the lengths of ordinary logins', async () => {
    const { link, target, nodeKey, ticket } = await setup();
    for (const fields of [login, { username: 'a', password: 'b' }]) {
        const next = await sealLogin(link, target, fields, 60_000);
        expect(next.id).not.toBe(ticket.id);
        expect(next.routeSeed).toBe(ticket.routeSeed);
        expect(next.ciphertext.slice(0, 24)).not.toBe(ticket.ciphertext.slice(0, 24));
        expect(next.ciphertext.length).toBe(ticket.ciphertext.length);
        expect(await openLogin(link, nodeKey, await toSealed(next))).toEqual(fields);
    }
});

test('a different site, admission, Mesh, node, key or pairing secret cannot open the response', async () => {
    const { link, nodeKey, ticket, sealed } = await setup();
    const other = await key();
    for (const patch of [
        { ownerKey: other }, { clientKey: other }, { networkId: nonce() }, { admission: nonce() }, { secret: nonce() },
        { origin: 'https://login.example.test' }, { origin: 'https://sub.login.example.test:9443' }
    ]) {
        const changed = { ...link, ...patch };
        expect(await querySeed(changed, nodeKey)).not.toBe(ticket.routeSeed);
        await expect(openLogin(changed, nodeKey, sealed)).rejects.toThrow();
    }
    expect(await querySeed(link, other)).not.toBe(ticket.routeSeed);
    await expect(openLogin(link, other, sealed)).rejects.toThrow();
});

test('changes to metadata, backup, IV, ciphertext, or tag invalidate the envelope', async () => {
    const { link, nodeKey, ticket, sealed } = await setup();
    for (const patch of [
        { id: nonce() }, { issued: ticket.issued - 1 }, { expires: ticket.expires + 1 },
        { head: nonce() }, { sourceId: nonce() }
    ]) {
        await expect(openLogin(link, nodeKey, await toSealed({ ...ticket, ...patch }))).rejects.toThrow();
    }
    const raw = sealed.ciphertext;
    for (const i of [0, 24, raw.length - 1]) {
        const ciphertext = raw.slice(0, i) + (raw[i] === '0' ? '1' : '0') + raw.slice(i + 1);
        await expect(openLogin(link, nodeKey, { ...sealed, ciphertext })).rejects.toThrow();
    }
    await expect(openLogin(link, nodeKey, { ...sealed, ciphertext: raw.slice(0, -2) })).rejects.toThrow();
});

test('expired, future and in-flight expired grants are rejected', async () => {
    const { link, nodeKey, sealed } = await setup();
    const clock = spyOn(Date, 'now');
    try {
        clock.mockReturnValue(sealed.expires);
        await expect(openLogin(link, nodeKey, sealed)).rejects.toThrow();
        clock.mockReturnValue(sealed.issued - 1);
        await expect(openLogin(link, nodeKey, sealed)).rejects.toThrow();
        clock.mockReturnValueOnce(sealed.issued).mockReturnValue(sealed.expires);
        await expect(openLogin(link, nodeKey, sealed)).rejects.toThrow();
    } finally { clock.mockRestore(); }
});

test('sealing requires a canonical site and a bounded grant for the paired client', async () => {
    const { link, target } = await setup();
    for (const invalid of [0, -1, 1.5, Infinity, maxQueryMs + 1]) {
        await expect(sealLogin(link, target, login, invalid)).rejects.toThrow();
    }
    for (const patch of [{ ownerKey: await key() }, { networkId: nonce() }, { nodeKey: link.ownerKey },
        { nodeKey: link.clientKey }, { clientKey: await key() }, { admission: nonce() }]) {
        await expect(sealLogin(link, { ...target, ...patch }, login, maxQueryMs)).rejects.toThrow();
    }
    for (const origin of ['http://login.example.test', link.origin + '/path', link.origin + '/']) {
        await expect(sealLogin({ ...link, origin }, target, login, maxQueryMs)).rejects.toThrow();
    }
});
