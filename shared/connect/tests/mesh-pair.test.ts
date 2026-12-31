import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { isTemporaryInvitation, pair, pairTemporary, route } from '@keewebx/p2p/pairing';
import { temporaryConnectLink } from '../src/mesh/provider';
import { wire } from './pair-wire';
import { connectRoute, isConnectBrowserRequest, pairConnect, type ConnectLink } from '../src/mesh/pair';
import { ConnectPairingError, isConnectOwnerInvitation, joinConnect, openConnectClient } from '../src/mesh/client';

const origin = 'https://login.example.test:8443';
const network = { relays: [], stun: [] };
const newIdentity = () => generateIdentity().then(identity);
const consent = async () => true;

async function setup() {
    const channel = wire();
    const owner = await newIdentity(), client = await newIdentity();
    const networkId = nonce();
    const cancel = new AbortController();
    const common = { transport: channel.transport, network, signal: cancel.signal, origin, confirm: consent };
    let invite!: (text: string) => void;
    const invitation = new Promise<string>(resolve => { invite = resolve; });
    return { ...channel, cancel, networkId, invitation,
        issuer: { ...common, identity: owner, intent: { networkId }, invite },
        scanner: { ...common, identity: client, invite() { throw Error('scanner cannot invite'); } } };
}

async function denied(a: Promise<ConnectLink>, b: Promise<ConnectLink>) {
    const results = await Promise.allSettled([a, b]);
    for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') expect(result.reason.message).toBe('Connect pairing unavailable');
    }
}

test.each(['owner', 'browser'])('universal QR shown by %s binds Connect only after both approvals', async first => {
    const { issuer, scanner, networkId, invitation, endpoints, sent } = await setup();
    const codes: string[] = [];
    const admitted: ConnectLink[] = [];
    const owner = (browserRequest?: string) => pairConnect({
        ...issuer, intent: { networkId, browserRequest, temporary: true, name: 'Owner phone' },
        confirm: async code => { codes.push(code); return true; },
        prepareAdmission: async link => {
            expect(codes).toEqual([expect.stringMatching(/^[0-9A-F]{10}$/), codes[0]]);
            admitted.push(link);
        }
    });
    const display = first === 'owner' ? owner() : undefined;
    const browser = joinConnect({
        ...scanner, ...(display ? { invitation: await invitation } : { showRequest: issuer.invite, temporary: true }),
        confirm: async (code, signal, reviewed) => {
            expect(signal.aborted).toBe(false);
            expect(reviewed).toEqual({ name: 'Owner phone', key: issuer.identity.publicKey });
            codes.push(code);
            return true;
        }
    });
    const text = await invitation;
    expect(isTemporaryInvitation(text)).toBe(true);
    expect(isConnectOwnerInvitation(text)).toBe(true);
    expect(isConnectOwnerInvitation(text, false)).toBe(false);
    expect(isConnectBrowserRequest(text)).toBe(false);
    if (first === 'browser') expect(JSON.parse(text)[1] - Date.now()).toBeLessThanOrEqual(120_000);
    const [link, profile] = await Promise.all([display ?? owner(text), browser]);
    const clientKey = (await identity(profile.keys)).publicKey;
    expect(profile.keys.privateKey.extractable).toBe(false);
    expect(link).toEqual(await temporaryConnectLink(link.secret, networkId, issuer.identity.publicKey, clientKey, origin));
    expect(link).toEqual(profile.link);
    expect(admitted).toEqual([link]);
    expect(Object.isFrozen(link)).toBe(true);
    for (const hidden of ['Owner phone', origin, networkId, link.admission, link.secret, link.ownerKey, clientKey]) {
        expect(text).not.toContain(hidden);
    }
    expect(sent.slice(-2)).toEqual(['saved', 'saved']);
    expect(endpoints.every(e => e.closed && !e.events.liveCatalog && !e.events.offlineVaults)).toBe(true);
});

test.each(['owner', 'browser'])('a signed opt-out reaches the browser without granting access (%s shows QR)', async first => {
    const { issuer, scanner, networkId, invitation, transport, sent, endpoints } = await setup();
    const stopped = Promise.withResolvers<unknown[]>();
    let approved = false;
    const owner = (request?: string) => pairTemporary(transport, issuer.identity, network, request, {
        declaration: { role: 'owner', name: 'Owner', networkId, ownerKey: issuer.identity.publicKey },
        connectDisabled: true,
        current: () => true, invite: issuer.invite,
        compare() { approved = true; },
        async paired() { approved = true; },
        complete() { approved = true; },
        failed(...args) { stopped.resolve(args); }
    });
    const display = first === 'owner' ? await owner() : undefined;
    const request = joinConnect({
        ...scanner, ...(display ? { invitation: await invitation } : { showRequest: issuer.invite, temporary: true }),
        confirm: (_, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(false)))
    }).catch(error => error);
    const job = display ?? await owner(await invitation);
    try {
        const error = await request;
        expect(error).toBeInstanceOf(ConnectPairingError);
        expect(error.reason).toBe('connect-disabled');
        expect(error.message).toBe('Connect pairing unavailable');
        expect(await stopped.promise).toEqual(['different-network', 'connect']);
        expect(sent.filter(value => !['hello', 'proof', 'declare'].includes(value))).toEqual(['connect-disabled']);
        expect(approved).toBe(false);
        expect(endpoints.every(port => port.closed)).toBe(true);
    } finally { job.stop(); }
});

test('a universal browser pairing cannot complete after refusal, withdrawal, or an origin mismatch', async () => {
    for (const reason of ['browser', 'owner', 'origin', 'admission', 'abort']) {
        const { issuer, scanner, networkId, invitation, cancel, endpoints } = await setup();
        let browserPrompts = 0, admitted = 0;
        const request = joinConnect({
            ...scanner, showRequest: issuer.invite, temporary: true,
            confirm: async () => {
                browserPrompts++;
                if (reason === 'abort') cancel.abort();
                return reason !== 'browser';
            }
        });
        const owner = pairConnect({
            ...issuer, origin: reason === 'origin' ? 'https://other.example.test' : origin,
            intent: { networkId, browserRequest: await invitation, temporary: true, name: 'Owner' },
            confirm: async () => reason !== 'owner',
            prepareAdmission: async () => { admitted++; throw Error('revoked'); }
        });
        await denied(request.then(profile => profile.link), owner);
        expect(admitted).toBe(reason === 'admission' ? 1 : 0);
        expect(endpoints.every(e => e.closed)).toBe(true);
        expect(browserPrompts).toBeLessThanOrEqual(1);
    }
});

test('a Connect-only owner never prompts to admit a full member through the same QR format', async () => {
    const { issuer, scanner, networkId, invitation, transport } = await setup();
    let prompted = false, admitted = false;
    const owner = pairConnect({
        ...issuer, intent: { networkId, temporary: true, name: 'Owner' },
        confirm: async () => { prompted = true; return true; },
        prepareAdmission: async () => { admitted = true; }
    });
    const job = await pairTemporary(transport, scanner.identity, network, await invitation, {
        declaration: { role: 'applicant', name: 'Regular browser' },
        current: () => true, invite() {}, compare() {}, paired: async () => {}, complete() {}, failed() {}
    });
    try {
        await expect(owner).rejects.toThrow('Connect pairing unavailable');
        expect(prompted).toBe(false);
        expect(admitted).toBe(false);
    } finally { job.stop(); }
});

test('browser QR lets the scanning owner admit the browser only after both comparisons', async () => {
    const { issuer: owner, scanner: browser, networkId, invitation, sent, endpoints } = await setup();
    const codes: string[] = [];
    const admitted: ConnectLink[] = [];
    async function confirm(code: string) { codes.push(code); return true; }
    const request = joinConnect({ ...browser, showRequest: owner.invite, confirm });
    const text = await invitation;
    expect(isConnectBrowserRequest(text)).toBe(true);
    expect(isConnectOwnerInvitation(text)).toBe(false);
    expect(sent).toHaveLength(0);
    const link = await pairConnect({ ...owner, confirm, intent: { networkId, browserRequest: text },
        prepareAdmission: async link => {
            expect(codes).toEqual([expect.stringMatching(/^[0-9A-F]{10}$/), codes[0]]);
            admitted.push(link);
        } });
    const profile = await request;
    expect(link).toEqual(profile.link);
    expect(link.ownerKey).toBe(owner.identity.publicKey);
    expect(link.clientKey).toBe((await identity(profile.keys)).publicKey);
    expect(link.networkId).toBe(networkId);
    expect(admitted).toEqual([link]);
    for (const privateValue of [origin, networkId, link.admission, link.ownerKey, link.clientKey, link.secret]) {
        expect(text).not.toContain(privateValue);
    }
    expect(sent.slice(-4)).toEqual(['approve', 'join', 'saved', 'saved']);
    expect(endpoints.every(e => e.closed && !e.events.liveCatalog && !e.events.offlineVaults)).toBe(true);
    expect(await connectRoute(profile.link, network)).toEqual(await connectRoute(link, network));
});

test('browser QR cannot admit itself or complete on refusal, failed authorization or changed scope', async () => {
    for (const reason of ['browser', 'owner', 'admission', 'origin', 'expiry']) {
        const { issuer: owner, scanner: browser, networkId, invitation, sent } = await setup();
        let prepared = 0, prompts = 0;
        const request = pairConnect({ ...browser, intent: { showBrowserRequest: true }, invite: owner.invite,
            confirm: async () => { prompts++; return reason !== 'browser'; },
            prepareAdmission: async () => { prepared++; } });
        const tuple = JSON.parse(await invitation);
        if (reason === 'expiry') tuple[1] -= 1000;
        await denied(request, pairConnect({ ...owner, intent: { networkId, browserRequest: JSON.stringify(tuple) },
            origin: reason === 'origin' ? 'https://other.example.test' : origin,
            confirm: async () => { prompts++; return reason !== 'owner'; },
            prepareAdmission: async () => { prepared++; throw Error('revoked'); } }));
        expect(prepared).toBe(reason === 'admission' ? 1 : 0);
        if (reason !== 'admission') expect(sent).not.toContain('join');
        if (reason === 'origin' || reason === 'expiry') expect(prompts).toBe(0);
    }
});

test('scanner refuses normal device and manual invites, malformed or expired requests before discovery', async () => {
    const { issuer: owner, endpoints, networkId } = await setup();
    const valid = Date.now() + 60_000;
    const body = [valid + 10_000, nonce(), nonce()];
    const raw = JSON.stringify(['kwx2', ...body]);
    const wrap = (inner: string, deadline = valid) => JSON.stringify(['kwx/connect-request/1', deadline, inner]);
    for (const browserRequest of ['', 'x'.repeat(400), raw, JSON.stringify(['kwx/connect-pair/1', networkId, nonce(), raw]),
        wrap(JSON.stringify(['kwx3', ...body, 'browser', networkId])), wrap(raw + ' '), wrap(raw) + ' ',
        wrap(raw, Date.now() - 1), wrap(raw, Date.now() + 180_000)]) {
        expect(isConnectBrowserRequest(browserRequest)).toBe(false);
        await expect(pairConnect({ ...owner, intent: { networkId, browserRequest } })).rejects.toThrow('Connect pairing unavailable');
    }
    expect(endpoints).toHaveLength(0);
});

test('pairing pins both keys, shows matching codes and enables no device capabilities', async () => {
    const { issuer, scanner, networkId, invitation, sent, endpoints } = await setup();
    const codes: string[] = [];
    async function confirm(code: string) { codes.push(code); return true; }
    const owner = pairConnect({ ...issuer, confirm });
    const text = await invitation;
    expect(isConnectOwnerInvitation(text)).toBe(true);
    expect(isConnectBrowserRequest(text)).toBe(false);
    const [link, client] = await Promise.all([owner, pairConnect({ ...scanner, confirm, intent: { invitation: text } })]);
    expect(client).toEqual(link);
    expect(Object.isFrozen(link)).toBe(true);
    expect(link).toEqual({ networkId, ownerKey: issuer.identity.publicKey, clientKey: scanner.identity.publicKey,
        origin, admission: expect.stringMatching(/^[a-f0-9]{64}$/), secret: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const sensitive of [origin, link.ownerKey, link.clientKey, link.secret]) expect(text).not.toContain(sensitive);
    expect(codes).toEqual([expect.stringMatching(/^[0-9A-F]{10}$/), codes[0]]);
    expect(sent.slice(-4)).toEqual(['approve', 'join', 'saved', 'saved']);
    expect(endpoints.every(e => e.closed && !e.events.liveCatalog && !e.events.ownerTransfer &&
        !e.events.interactiveCatalog && !e.events.offlineVaults && !e.events.vaultReports)).toBe(true);
    const address = await connectRoute(link, network);
    expect(await connectRoute(client, network)).toEqual(address);
    for (const purpose of ['pair', 'sync', 'catalog', 'admit', 'enroll'] as const) {
        expect((await route(link.secret, network, purpose)).room).not.toBe(address.room);
    }
    for (const delta of [{ networkId: nonce() }, { admission: nonce() }, { origin: 'https://example.test' },
        { ownerKey: link.clientKey, clientKey: link.ownerKey }]) {
        expect((await connectRoute({ ...link, ...delta }, network)).room).not.toBe(address.room);
    }
});

test('both sides must approve and a comparison error is never disclosed', async () => {
    for (const side of ['owner', 'client', 'error']) {
        const { issuer, scanner, invitation, sent } = await setup();
        const owner = pairConnect({ ...issuer, confirm: async () => side !== 'owner' });
        const client = pairConnect({ ...scanner, intent: { invitation: await invitation }, confirm: async () => {
            if (side === 'error') throw Error('private detail');
            return side !== 'client';
        } });
        await denied(owner, client);
        expect(sent).not.toContain('join');
    }
});

test('a saved companion profile opens only with the original site, client key and live document', async () => {
    const { issuer, invitation, transport, endpoints, cancel } = await setup();
    const owner = pairConnect(issuer);
    const profile = await joinConnect({
        transport, network, invitation: await invitation, signal: cancel.signal, origin, confirm: consent
    });
    const link = await owner;
    expect(profile.keys.privateKey.extractable).toBe(false);
    expect(profile.link).toEqual(link);
    const before = endpoints.length;
    const open = (site: string, keys = profile.keys) =>
        openConnectClient({ transport, network }, { ...profile, keys }, site, cancel.signal);
    const client = await open(origin);
    expect(client.peerKey).toBe(link.ownerKey);
    expect(client.identity.publicKey).toBe(link.clientKey);
    expect(client.current()).toBe(true);
    await expect(open('https://login.example.test')).rejects.toThrow();
    await expect(open(origin, await generateIdentity())).rejects.toThrow();
    cancel.abort();
    expect(client.current()).toBe(false);
    await expect(open(origin)).rejects.toThrow();
    expect(endpoints).toHaveLength(before);
});

test('a changed origin, network or admission invalidates the signed comparison', async () => {
    for (const field of [0, 1, 2]) {
        const { issuer, scanner, invitation, sent } = await setup();
        let prompts = 0;
        async function confirm() { prompts++; return true; }
        const owner = pairConnect({ ...issuer, confirm });
        const tuple = JSON.parse(await invitation);
        if (field) tuple[field] = nonce();
        await denied(owner, pairConnect({ ...scanner, confirm, origin: field ? origin : 'https://login.example.test',
            intent: { invitation: JSON.stringify(tuple) } }));
        expect(prompts).toBe(0);
        expect(sent).not.toContain('approve');
    }
});

test('copied invitations cannot turn a second scanner into the issuer', async () => {
    const { issuer, scanner, invitation, cancel } = await setup();
    const issuing = pairConnect(issuer);
    const intent = { invitation: await invitation };
    cancel.abort();
    await expect(issuing).rejects.toThrow();
    const { transport } = wire();
    let prompts = 0;
    const options = { ...scanner, intent, transport, signal: new AbortController().signal,
        confirm: async () => { prompts++; return true; } };
    await denied(pairConnect(options), pairConnect({ ...options, identity: await newIdentity() }));
    expect(prompts).toBe(0);
});

test('a raw device pairing cannot be substituted for restricted admission', async () => {
    const { issuer, scanner, invitation, transport, sent } = await setup();
    const owner = pairConnect(issuer);
    const raw = JSON.parse(await invitation)[3];
    let reached = false;
    const unexpected = () => { reached = true; };
    const job = await pair(transport, scanner.identity, 'device', network, raw, {
        current: () => true, invite: unexpected, compare: unexpected, paired: async () => unexpected(),
        complete: unexpected, failed() {}
    });
    try {
        await expect(owner).rejects.toThrow();
        expect(reached).toBe(false);
        expect(sent).not.toContain('approve');
    } finally { job.stop(); }
});

test('abort during consent or before receipt cannot release an unfinished link', async () => {
    for (const phase of ['compare', 'saved']) {
        const { issuer, scanner, invitation, cancel, intercept, endpoints } = await setup();
        intercept(op => { if (op === phase) cancel.abort(); });
        const owner = pairConnect(issuer);
        const client = pairConnect({ ...scanner, intent: { invitation: await invitation },
            confirm: async () => { if (phase === 'compare') cancel.abort(); return true; } });
        await denied(owner, client);
        expect(endpoints.every(e => e.closed)).toBe(true);
    }
});

test('invalid or expired envelopes and noncanonical sites never start discovery', async () => {
    const { scanner, endpoints } = await setup();
    const stale = JSON.stringify(['kwx2', Date.now() - 1, nonce(), nonce()]);
    const expired = JSON.stringify(['kwx4', Date.now() - 1, nonce(), nonce()]);
    const malformed = JSON.stringify(['kwx4', Date.now() + 60_000, nonce(), nonce(), 'owner']);
    for (const invitation of ['', '[', 'x'.repeat(520), stale, expired, malformed,
        JSON.stringify(['kwx/connect-pair/1', nonce(), nonce(), stale])]) {
        expect(isConnectOwnerInvitation(invitation)).toBe(false);
        await expect(pairConnect({ ...scanner, intent: { invitation } })).rejects.toThrow('Connect pairing unavailable');
    }
    for (const invalid of ['https://example.test/', 'http://example.test']) {
        await expect(pairConnect({ ...scanner, intent: { networkId: nonce() }, origin: invalid })).rejects.toThrow();
    }
    expect(endpoints).toHaveLength(0);
});
