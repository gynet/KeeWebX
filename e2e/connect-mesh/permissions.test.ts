import { expect, spyOn, test } from 'bun:test';
import { ProtectedValue } from '../../core/db';
import { ConnectVaultOwner } from '../../extensions/connect/app/mesh/owner';
import { requestMeshFill } from '../../shared/connect/src/mesh/client';
import { pairConnect, connectRoute } from '../../shared/connect/src/mesh/pair';
import { encodeBody, fillScope, protocol } from '../../shared/connect/src/mesh/protocol';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { signClientProfile, verifyClientProfile } from '../../shared/mesh/src/client-profile';
import { verifyConnectMember } from '../../shared/mesh/src/connect';
import { joinDeviceNetwork, readDeviceNetwork } from '../../shared/mesh/src/device-network';
import { connect } from '../../shared/p2p/src/session';
import { openDemoVault } from './vault';
import { openMesh } from './dependency';

const origin = 'https://login.keewebx.test:8443';
const network = { relays: [], stun: [] };

async function enrolled() {
    // Real KDBX load, independent signing keys and a joined owner. Only the
    // ordered transport and the two interactive decisions are simulated.
    const db = await openDemoVault(origin);
    const keys = await identity(await generateIdentity());
    const client = await identity(await generateIdentity());
    const directory = { network: joinDeviceNetwork(readDeviceNetwork(undefined), nonce(), keys.publicKey, 'owner'), devices: [] };
    const { transport, sent, endpoints, intercept } = wire();
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const mesh = await openMesh(signal, async () => directory.network.phase === 'joined');
    const prompts: string[] = [];
    const policy = { approve: async (_signal: AbortSignal) => true, directoryAvailable: true };
    const owner = new ConnectVaultOwner({
        identity: keys, transport, network, directory: () => directory, database: () => db, signal, mesh: mesh.access,
        async verifyDirectory() {
            if (!policy.directoryAvailable) throw Error('Directory unavailable');
        },
        confirm(request, pin, scope) {
            prompts.push(request.origin);
            if (request.peerKey !== client.publicKey || pin.account !== 'demo@example.test') throw Error('unexpected approval');
            return policy.approve(scope);
        }
    });

    async function join(pairing = signal) {
        let invite!: (text: string) => void;
        const received = new Promise<string>(resolve => { invite = resolve; });
        const codes: string[] = [];
        const confirm = async (code: string) => { codes.push(code); return true; };
        const admission = owner.invite(origin, { invite, confirm }, pairing);
        const scanner = received.then(invitation => pairConnect({
            transport, network, identity: client, signal: pairing, origin, intent: { invitation }, confirm,
            invite() { throw Error('unexpected invitation'); }
        }));
        const [member, link] = await Promise.all([admission, scanner]);
        expect(codes).toHaveLength(2);
        expect(codes[0]).toBe(codes[1]);
        const binding = await verifyConnectMember(member, link);
        expect(member.role).toBe('connect');
        expect(member.permission).toBe('fill');
        expect('secret' in member).toBe(false);
        expect(directory.devices).toHaveLength(0);
        const route = await connectRoute(link, network);
        const endpoint = { route, identity: client, peerKey: keys.publicKey, signal, current: () => !signal.aborted,
            transport, timeoutMs: 3000 };
        return {
            member, endpoint, binding,
            serve: () => owner.serve(member, signal),
            // Keep the original signed channel and route even when the request
            // targets another site. The provider must enforce its own policy.
            fill: (target = origin) => Promise.all([owner.serve(member, signal),
                requestMeshFill({ ...endpoint, origin: target })])
        };
    }
    const joined = await join();
    const secrets = [...db.getDefaultGroup().allEntries()].flatMap(entry =>
        [...entry.fields.values()].filter((v): v is ProtectedValue => v instanceof ProtectedValue));
    const reads = secrets.map(value => spyOn(value, 'getBinary'));
    return {
        ...joined, owner, sent, endpoints, intercept, policy, prompts, join, mesh,
        reads: () => reads.reduce((count, read) => count + read.mock.calls.length, 0),
        close() {
            owner.close();
            lifetime.abort();
            for (const read of reads) read.mockRestore();
        }
    };
}

test('disabling Mesh during owner approval cancels the prompt and retires the old connection', async () => {
    const f = await enrolled();
    try {
        let prompt: AbortSignal | undefined;
        f.policy.approve = async scope => {
            prompt = scope;
            f.mesh.disable();
            return true;
        };
        await expect(f.fill()).rejects.toThrow();
        expect(prompt?.aborted).toBe(true);
        expect(f.sent).not.toContain('fill');
        expect(f.reads()).toBe(0);
        const before = f.endpoints.length;
        await expect(f.serve()).rejects.toThrow();
        expect(f.endpoints).toHaveLength(before);
    } finally { f.close(); }
});

test('enrolled client is restricted to one approved account on the original HTTPS site', async () => {
    const f = await enrolled();
    try {
        for (const site of ['https://unrelated.example.test', 'https://sub.login.keewebx.test:8443',
            'https://login.keewebx.test:9443']) {
            expect(await f.fill(site)).toEqual(['denied', null]);
        }
        expect(f.prompts).toEqual([]);
        expect(f.reads()).toBe(0);
        expect(await f.fill()).toEqual(['sent', { username: 'demo@example.test', password: 'demo-only-123' }]);
        expect(f.prompts).toEqual([origin]);
        expect(f.reads()).toBe(1);
        f.policy.approve = async () => false;
        expect(await f.fill()).toEqual(['denied', null]);
        expect(f.prompts).toEqual([origin, origin]);
        expect(f.reads()).toBe(1);
    } finally { f.close(); }
});

test('authenticated Connect operations cannot enumerate, obtain a vault or backup, or grant roles', async () => {
    const f = await enrolled();
    try {
        const { transport, route, identity, peerKey } = f.endpoint;
        for (const op of ['list', 'catalog', 'vault', 'backup', 'sync', 'role', 'admit']) {
            const serving = f.serve();
            const scope = fillScope(identity.publicKey, peerKey);
            const replies: string[][] = [];
            const session = connect(transport, route, identity, scope, peerKey, {
                check() {}, closed() {},
                async ready() { await session.send([protocol, op, nonce()], encodeBody([origin])); },
                async message(frame) { replies.push(frame); }
            });
            try { await expect(serving).rejects.toThrow(); }
            finally { await session.close(); }
            expect(f.sent).toContain(op);
            expect(replies).toEqual([]);
        }
        expect(f.sent).not.toContain('fill');
        expect(f.prompts).toEqual([]);
        expect(f.reads()).toBe(0);
    } finally { f.close(); }
});

test('a signed Userscript profile cannot restore a revoked KDBX fill or follow a replacement pairing', async () => {
    const f = await enrolled();
    try {
        const profile = await signClientProfile(f.endpoint.identity, f.binding, 1, {
            name: 'Firefox', clientType: 'userscript', version: null, capabilities: [], vapidPublicKey: null
        });
        expect(await verifyClientProfile(profile, f.binding)).toEqual(profile);
        expect(f.owner.revoke(f.member)).toBe(true);
        await expect(f.serve()).rejects.toThrow();
        const next = await f.join();
        expect(next.binding.clientKey).toBe(f.binding.clientKey);
        await expect(verifyClientProfile(profile, next.binding)).rejects.toThrow();
        await expect(f.serve()).rejects.toThrow();
        expect(f.prompts).toEqual([]);
        expect(f.reads()).toBe(0);
        expect(await next.fill()).toEqual(['sent', { username: 'demo@example.test', password: 'demo-only-123' }]);
        expect(f.reads()).toBe(1);
    } finally { f.close(); }
});

test('revoking a pending approval prevents reading and the old signed admission stays revoked after rejoin', async () => {
    const f = await enrolled();
    try {
        let opened!: (scope: AbortSignal) => void;
        const pending = new Promise<AbortSignal>(resolve => { opened = resolve; });
        let approve!: (allowed: boolean) => void;
        f.policy.approve = scope => new Promise(resolve => { approve = resolve; opened(scope); });
        const request = f.fill();
        const scope = await pending;
        expect(f.reads()).toBe(0);
        expect(f.owner.revoke(f.member)).toBe(true);
        expect(scope.aborted).toBe(true);
        approve(true);
        await expect(request).rejects.toThrow();
        expect(f.sent).not.toContain('fill');
        expect(f.reads()).toBe(0);
        const before = f.endpoints.length;
        await expect(f.serve()).rejects.toThrow();
        expect(f.endpoints).toHaveLength(before);
        f.policy.approve = async () => true;
        const next = await f.join();
        expect(next.member.admission).not.toBe(f.member.admission);
        expect(next.endpoint.route.room).not.toBe(f.endpoint.route.room);
        await expect(f.serve()).rejects.toThrow();
        expect(f.owner.revoke(f.member)).toBe(false);
        // Retry from the previous profile while the owner is serving the new
        // admission for the same signing key. Only the new room may match.
        const stale = new AbortController();
        const retry = requestMeshFill({ ...f.endpoint, origin, signal: stale.signal });
        try {
            expect(await next.fill()).toEqual(['sent', { username: 'demo@example.test', password: 'demo-only-123' }]);
            expect(f.endpoints.filter(e => e.room === f.endpoint.route.room && !e.closed)).toHaveLength(1);
        } finally {
            stale.abort();
            await expect(retry).rejects.toThrow();
        }
        expect(f.prompts).toEqual([origin, origin]);
        expect(f.reads()).toBe(1);
    } finally { f.close(); }
});

test('a refused duplicate admission sends no saved receipt and preserves the existing grant', async () => {
    const f = await enrolled();
    try {
        const start = f.sent.length;
        await expect(f.join()).rejects.toThrow();
        expect(f.sent.slice(start)).toContain('join');
        expect(f.sent.slice(start)).not.toContain('saved');
        expect(await f.fill()).toEqual(['sent', { username: 'demo@example.test', password: 'demo-only-123' }]);
    } finally { f.close(); }
});

test('losing access to the persisted Mesh profile during consent invalidates the session', async () => {
    const f = await enrolled();
    try {
        f.policy.approve = async () => { f.policy.directoryAvailable = false; return true; };
        await expect(f.fill()).rejects.toThrow();
        expect(f.prompts).toEqual([origin]);
        expect(f.reads()).toBe(0);
        expect(f.sent).not.toContain('fill');
        f.policy.directoryAvailable = true;
        await expect(f.serve()).rejects.toThrow();
    } finally { f.close(); }
});

test('an interrupted signed admission releases its reservation before a fresh pairing', async () => {
    const f = await enrolled();
    try {
        expect(f.owner.revoke(f.member)).toBe(true);
        const cancel = new AbortController();
        f.intercept(op => { if (op === 'saved') cancel.abort(); });
        await expect(f.join(cancel.signal)).rejects.toThrow();
        expect(cancel.signal.aborted).toBe(true);
        expect(f.reads()).toBe(0);
        f.intercept(() => {});
        const next = await f.join();
        expect(await next.fill()).toEqual(['sent', { username: 'demo@example.test', password: 'demo-only-123' }]);
    } finally { f.close(); }
});
