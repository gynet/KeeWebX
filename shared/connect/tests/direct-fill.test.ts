import { expect, test } from 'bun:test';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { connect } from '@keewebx/p2p/session';
import { joinConnect, openConnectClient, probeDirectProvider, receiveDirectDirectory, requestDirectFill,
    requestMeshFill } from '../src/mesh/client';
import { encodeBody, fillScope, protocol } from '../src/mesh/protocol';
import { connectRoute, pairConnect, providerLink, sendDirectDirectory, serveDirectFill, serveMeshFill,
    type DirectFillProvider } from '../src/mesh/provider';
import { wire } from './pair-wire';

const origin = 'https://login.example.test:8443';
const sample = { username: 'synthetic', password: 'fixture-only' };
const newIdentity = () => generateIdentity().then(identity);

async function paired() {
    const channel = wire();
    const network = { relays: [], stun: [] };
    const browser = { transport: channel.transport, network };
    const cancel = new AbortController();
    const signal = cancel.signal;
    const owner = await newIdentity();
    let invite!: (text: string) => void;
    const invitation = new Promise<string>(resolve => { invite = resolve; });
    const options = { ...browser, signal, origin, confirm: async () => true };
    const ready = pairConnect({ ...options, identity: owner, intent: { networkId: nonce() }, invite });
    const profile = await joinConnect({ ...options, invitation: await invitation });
    const link = await ready;
    const host: DirectFillProvider = {
        ...browser, identity: owner, signal, link, current: () => true,
        allowOrigin: candidate => candidate === origin,
        approve: async () => ({ current: () => true, read: () => sample })
    };
    return { ...channel, cancel, signal, owner, browser, profile, link, host };
}

test('direct probes send only a fresh nonce, never ask for a login and leave the next fill independent', async () => {
    const { browser, profile, signal, host, owner, endpoints, transport } = await paired();
    const frames: string[][] = [];
    const open = transport.open;
    transport.open = (...args) => {
        const port = open(...args);
        const send = port.send;
        port.send = (frame, bytes, authorize) => {
            if (frame[0] === 'data') {
                expect(bytes).toBeUndefined();
                frames.push(frame.slice(3));
            }
            return send(frame, bytes, authorize);
        };
        return port;
    };
    let policy = 0, prompts = 0;
    const provider = { ...host, allowOrigin() { policy++; return true; },
        async approve() { prompts++; return { current: () => true, read: () => sample }; } };
    const ids = new Set<string>();
    for (let i = 0; i < 2; i++) {
        expect(await Promise.all([serveDirectFill(provider), probeDirectProvider(browser, profile, signal, owner.publicKey)]))
            .toEqual(['presence', undefined]);
        const id = frames[0][2];
        ids.add(id);
        expect(frames.splice(0)).toEqual(['ping', 'pong', 'ack', 'done'].map(op => [protocol, op, id]));
        expect(endpoints.every(port => port.closed)).toBe(true);
    }
    expect(ids.size).toBe(2);
    expect([policy, prompts]).toEqual([0, 0]);
    transport.open = open;
    expect(await Promise.all([serveDirectFill(provider), requestDirectFill(browser, profile, origin, signal)]))
        .toEqual(['sent', sample]);
    expect(prompts).toBe(1);
});

test('a probe pins the selected member even with the owner offline and cannot fall back to another key', async () => {
    const { browser, profile, signal, host, link, endpoints } = await paired();
    const member = await newIdentity();
    const provider = { ...host, identity: member, link: await providerLink(link, member.publicKey) };
    const probe = () => probeDirectProvider(browser, profile, signal, member.publicKey);
    expect(await Promise.all([probe(), serveDirectFill(provider)])).toEqual([undefined, 'presence']);
    const results = await Promise.allSettled([probe(), serveDirectFill({ ...provider, identity: host.identity })]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    const count = endpoints.length;
    await expect(probeDirectProvider(browser, profile, signal, link.clientKey)).rejects.toThrow();
    await expect(probeDirectProvider(browser, profile, AbortSignal.abort(), link.ownerKey)).rejects.toThrow();
    expect(endpoints.length).toBe(count);
});

test('a signed probe cannot carry a body, switch to a fill, or use the general fill endpoint', async () => {
    const { host, profile, browser, signal, sent } = await paired();
    const client = await openConnectClient(browser, profile, origin, signal);
    const scope = fillScope(client.identity.publicKey, client.peerKey);
    let prompts = 0;
    host.approve = async () => { prompts++; return null; };
    for (const mode of ['body', 'fill', 'general']) {
        const service = mode === 'general' ? serveMeshFill({ ...host, route: client.route, peerKey: host.link.clientKey })
            : serveDirectFill(host);
        const session = connect(browser.transport, client.route, client.identity, scope, client.peerKey, {
            check() {}, closed() {},
            async ready() {
                await session.send([protocol, 'ping', nonce()], mode === 'body' ? encodeBody([origin]) : undefined);
            },
            async message() {
                await session.send([protocol, 'request', nonce()], encodeBody([origin]));
            }
        });
        await expect(service).rejects.toThrow();
        await session.close();
    }
    expect(prompts).toBe(0);
    expect(sent.filter(op => op === 'pong')).toHaveLength(1);
    expect(sent).not.toContain('fill');
});

test('even signed fill responses, wrong nonces, payloads and unconfirmed pongs cannot prove presence', async () => {
    const { host, profile, browser, signal, link } = await paired();
    const route = await connectRoute(link, browser.network);
    const scope = fillScope(link.clientKey, link.ownerKey);
    for (const mode of ['fill', 'denied', 'done', 'wrong-id', 'body', 'close']) {
        const session = connect(browser.transport, route, host.identity, scope, link.clientKey, {
            check() {}, closed() {}, async ready() {},
            async message([, operation, id]) {
                if (operation === 'ack') return session.close();
                const op = ['fill', 'denied', 'done'].includes(mode) ? mode : 'pong';
                await session.send([protocol, op, mode === 'wrong-id' ? nonce() : id],
                    mode === 'body' ? encodeBody([origin]) : undefined);
            }
        });
        await expect(probeDirectProvider(browser, profile, signal, link.ownerKey)).rejects.toThrow();
        await session.close();
    }
});

test('cancellation or revocation during a probe prevents a successful receipt', async () => {
    for (const cancel of [true, false]) {
        const { browser, profile, host, link, signal, intercept, sent } = await paired();
        const controller = new AbortController();
        let live = true;
        intercept(op => {
            if (op === 'pong') {
                if (cancel) controller.abort();
                else live = false;
            }
        });
        const results = await Promise.allSettled([
            serveDirectFill({ ...host, current: () => live }),
            probeDirectProvider(browser, profile, AbortSignal.any([signal, controller.signal]), link.ownerKey)
        ]);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
        expect(sent).not.toContain('done');
    }
});

test('a damaged signed pong is rejected without acknowledging presence', async () => {
    const { browser, profile, host, link, signal, transport, sent } = await paired();
    const open = transport.open;
    transport.open = (...args) => {
        const port = open(...args);
        const send = port.send;
        port.send = (frame, bytes, authorize) => {
            if (frame[4] === 'pong') frame[2] = nonce();
            return send(frame, bytes, authorize);
        };
        return port;
    };
    const results = await Promise.allSettled([
        serveDirectFill(host), probeDirectProvider(browser, profile, signal, link.ownerKey)
    ]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(sent.slice(-2)).toEqual(['ping', 'pong']);
});

test('one pairing permits repeated direct requests with fresh approvals and no device or vault protocols', async () => {
    const { browser, profile, signal, host, endpoints, sent } = await paired();
    const ids = new Set<string>();
    let reads = 0;
    host.approve = async request => {
        expect(request.origin).toBe(origin);
        expect(request.peerKey).toBe(profile.link.clientKey);
        ids.add(request.id);
        return ids.size === 2 ? null : { current: () => true, read() { reads++; return sample; } };
    };
    for (const allowed of [true, false, true]) {
        const result = await Promise.all([requestDirectFill(browser, profile, origin, signal), serveDirectFill(host)]);
        expect(result).toEqual(allowed ? [sample, 'sent'] : [null, 'denied']);
        expect(sent.slice(-4)).toEqual(['request', allowed ? 'fill' : 'denied', 'ack', 'done']);
    }
    expect(ids.size).toBe(3);
    expect(reads).toBe(2);
    expect(endpoints.every(({ closed, events }) => closed && !events.liveCatalog && !events.offlineVaults &&
        !events.vaultReports && !events.ownerTransfer && !events.deviceNames && !events.editorPolicies)).toBe(true);
});

test('the authenticated directory carries only keys and a scoped provider can answer with the owner offline', async () => {
    const { browser, owner, profile, link, signal, host, endpoints } = await paired();
    const member = await newIdentity();
    const other = await newIdentity();
    const directory = [owner.publicKey, member.publicKey];
    const [keys] = await Promise.all([
        receiveDirectDirectory(browser, profile, signal),
        sendDirectDirectory(browser, owner, link, directory, signal)
    ]);
    expect(keys).toEqual(directory);
    const address = endpoints.at(-1)!.room;
    const restricted = await providerLink(link, keys[1]);
    expect(restricted.secret).not.toBe(link.secret);
    expect(restricted.ownerKey).toBe(owner.publicKey);
    expect(await providerLink(link, owner.publicKey)).toEqual(link);
    const routes = await Promise.all([link, restricted, await providerLink(link, other.publicKey)]
        .map(pair => connectRoute(pair, browser.network)));
    expect(new Set([address, ...routes.map(route => route.room)]).size).toBe(4);

    const offline = wire();
    const channel = { ...browser, transport: offline.transport };
    const result = await Promise.all([
        serveDirectFill({ ...host, ...channel, link: restricted, identity: member }),
        requestDirectFill(channel, profile, origin, signal, keys[1])
    ]);
    expect(result).toEqual(['sent', sample]);
    expect(offline.endpoints.map(port => port.room)).toEqual([routes[1].room, routes[1].room]);
    expect(offline.sent).not.toContain('directory');

    const [cleared] = await Promise.all([
        receiveDirectDirectory(browser, profile, signal),
        sendDirectDirectory(browser, owner, link, [], signal)
    ]);
    expect(cleared).toEqual([]);
});

test('an invalid directory or mismatched identity never opens a route', async () => {
    const { browser, owner, profile, signal, link, endpoints } = await paired();
    const before = endpoints.length;
    for (const providers of [['invalid'], [link.clientKey], [link.ownerKey, link.ownerKey], Array(65).fill(link.ownerKey)]) {
        await expect(sendDirectDirectory(browser, owner, link, providers, signal)).rejects.toThrow();
    }
    await expect(sendDirectDirectory(browser, await newIdentity(), link, [], signal)).rejects.toThrow();
    await expect(receiveDirectDirectory(browser, { link, keys: await generateIdentity() }, signal)).rejects.toThrow();
    await expect(requestDirectFill(browser, profile, origin, signal, link.clientKey)).rejects.toThrow();
    await expect(requestDirectFill(browser, profile, 'https://login.example.test', signal)).rejects.toThrow();
    expect(endpoints.length).toBe(before);
});

test('a different member cannot answer even with the correct scoped discovery secret', async () => {
    const { browser, profile, signal, link, host, sent } = await paired();
    const member = await newIdentity();
    let prompts = 0;
    const result = await Promise.allSettled([
        serveDirectFill({ ...host, identity: await newIdentity(), link: await providerLink(link, member.publicKey),
            approve: async () => { prompts++; return null; } }),
        requestDirectFill(browser, profile, origin, signal, member.publicKey)
    ]);
    expect(result.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(prompts).toBe(0);
    expect(sent).not.toContain('fill');
});

test('a client bypassing the local origin check cannot query another site', async () => {
    const { browser, profile, signal, host } = await paired();
    const client = await openConnectClient(browser, profile, origin, signal);
    let prompts = 0;
    const result = await Promise.all([
        serveDirectFill({ ...host, allowOrigin: () => true, approve: async () => { prompts++; return null; } }),
        requestMeshFill({ ...client, origin: 'https://login.example.test' })
    ]);
    expect(result).toEqual(['denied', null]);
    expect(prompts).toBe(0);
});

test('revoking a member grant during approval blocks reading, sending and future sessions', async () => {
    const { browser, profile, signal, link, host, sent, endpoints } = await paired();
    const member = await newIdentity();
    let live = true, reads = 0;
    const provider = {
        ...host, identity: member, link: await providerLink(link, member.publicKey),
        current: () => live, approve: async () => {
            live = false;
            return { current: () => true, read() { reads++; return sample; } };
        }
    };
    const result = await Promise.allSettled([
        serveDirectFill(provider), requestDirectFill(browser, profile, origin, signal, member.publicKey)
    ]);
    expect(result.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(reads).toBe(0);
    expect(sent).not.toContain('fill');
    const before = endpoints.length;
    await expect(serveDirectFill(provider)).rejects.toThrow();
    expect(endpoints.length).toBe(before);
});
