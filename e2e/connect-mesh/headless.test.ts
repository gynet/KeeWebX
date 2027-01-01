import { expect, spyOn, test } from 'bun:test';
import { openMesh } from './dependency';
import { ConnectQueryService } from '../../companions/headless/src/connect-query';
import { HeadlessPush } from '../../companions/headless/src/web-push';
import { createConnectFixture } from '../../companions/headless/tests/connect-fixture';
import { ProtectedValue } from '../../core/db';
import { withdrawDelegation } from '../../extensions/connect/app/mesh/delegation';
import { serveUnlockedMember } from '../../extensions/connect/app/mesh/member';
import { ConnectVaultOwner } from '../../extensions/connect/app/mesh/owner';
import { joinConnect, receiveClientGrant, requestMemberFill, type ClientNetwork } from '../../shared/connect/src/mesh/client';
import { approvalRoute, controlRoute, receiveMemberGrant, sendControl } from '../../shared/connect/src/mesh/provider';
import { makeRequest } from '../../shared/connect/src/mesh/live-box';
import { forwardRequest, queryRoute } from '../../shared/connect/src/mesh/query-channel';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { vaultMembership, type MemberCapability } from '../../shared/mesh/src/membership';
import { joinDeviceNetwork, readDeviceNetwork } from '../../shared/mesh/src/device-network';
import { loopback } from './loopback';
import { editDemoVault, openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';
const login = { username: 'demo@example.test', password: 'demo-only-123' };

async function scenario(options?: ClientNetwork, rights: MemberCapability[] = ['read', 'forward'],
    onWake?: (init: RequestInit) => void) {
    const f = await createConnectFixture();
    const bus = wire();
    const channel = options ?? { transport: bus.transport, network: { relays: [], stun: [] } };
    const { network, transport } = channel;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const ownerLife = new AbortController();
    const dispose = () => { lifetime.abort(); ownerLife.abort(); f.close(); };
    try {
        const { networkId, ownerKey, signature: rosterSignature } = f.roster;
        const vaultId = nonce();
        // The Vault Owner is a different signer. No network administrator can confer vault rights.
        const vaultOwner = await identity(await generateIdentity());
        const vaultOwnerKey = vaultOwner.publicKey;
        const authority = vaultMembership(vaultId, vaultOwnerKey, null);
        const access = vaultMembership(vaultId, vaultOwnerKey, null);
        const signed = await authority.issue(vaultOwner, [
            { ...await authority.prove(f.approver), capabilities: rights },
            { ...await authority.prove(f.local), capabilities: ['storage-only'] }
        ]);
        const membership = await access.accept(signed.list);
        const withdrawn = await authority.issue(vaultOwner, []);
        expect(() => membership.guard(f.local.publicKey)('read')).toThrow();
        const directory = {
            network: joinDeviceNetwork(readDeviceNetwork(undefined), networkId, ownerKey, 'owner'),
            devices: [f.node, f.browser]
        };
        const inbound: string[] = [];
        let push: HeadlessPush | undefined;
        if (onWake) {
            push = await HeadlessPush.create({
                localKey: f.node.key, receiverKey: f.browser.key, signal, current: f.current,
                async fetch(_url, init) { onWake(init); return new Response(null, { status: 201 }); }
            });
            push.bind(f.roster, [f.owner, f.member], signal);
            expect(push.subscribe(f.browser.key, { vapidPublicKey: push.publicKeyFor(f.browser.key),
                endpoint: 'https://web.push.apple.com/fixture_0000000000' })).toBe(true);
        }
        const service = await ConnectQueryService.start({
            push, network, local: f.local, owner: f.owner, roster: f.roster, current: f.current,
            transport: {
                open(address, events, mode) {
                    return transport.open(address, {
                        ...events,
                        message(frame, bytes) {
                            inbound.push(JSON.stringify(frame), new TextDecoder().decode(bytes));
                            return events.message(frame, bytes);
                        }
                    }, mode);
                }
            },
            devices: [f.owner, f.member], signal
        });
        const [ownerDb, db] = await Promise.all([openDemoVault(origin), openDemoVault(origin)]);
        const issuer = await openMesh(ownerLife.signal, async () => directory.network.phase === 'joined');
        const approver = await openMesh(signal, async () => f.roster.members.some(m => m.key === f.approver.publicKey));
        const owner = new ConnectVaultOwner({
            mesh: issuer.access,
            ...channel, identity: f.issuer, signal: ownerLife.signal, database: () => ownerDb,
            directory: () => directory, async verifyDirectory() {},
            async confirm() { throw Error('Unexpected owner fill'); }
        });
        let invite!: (text: string) => void;
        const invitation = new Promise<string>(resolve => { invite = resolve; });
        const codes: string[] = [];
        const confirm = async (code: string) => { codes.push(code); return true; };
        const [client, profile] = await Promise.all([
            owner.invite(origin, { invite, confirm }, signal),
            invitation.then(text => joinConnect({ ...channel, origin, invitation: text, confirm, signal }))
        ]);
        expect(codes).toHaveLength(2);
        expect(codes[0]).toBe(codes[1]);
        expect(client.role).toBe('connect');
        expect(() => membership.guard(client.clientKey)).toThrow();
        expect(f.roster.members.some(m => m.key === client.clientKey)).toBe(false);
        const target = { nodeKey: f.node.key, memberKey: f.browser.key, rosterSignature, vaultId };
        const policy = { target, nodeSecret: f.node.secret, memberSecret: f.browser.secret, ttlMs: 120_000,
            authorized: () => true, confirm: async () => true };
        await expect(owner.delegate(client, { ...policy, authorized: () => false }, signal)).rejects.toThrow();
        const [grant, clientScope, memberScope] = await Promise.all([
            owner.delegate(client, policy, signal),
            receiveClientGrant(channel, profile, signal),
            receiveMemberGrant({ ...channel, identity: f.approver, signal, current: () => true },
                { networkId, ownerKey, nodeKey: f.memberNode.key, vaultId, rosterSignature },
                f.browserOwner.secret, origin, scope => scope.clientKey === client.clientKey)
        ]);
        expect(clientScope).toEqual(grant);
        expect(memberScope).toEqual(grant);
        expect('secret' in clientScope).toBe(false);
        const ownerOffline = () => ownerLife.abort();
        const route = await approvalRoute(network, memberScope, f.memberNode.secret);
        const prompts: string[] = [];
        const state = {
            unlocked: true, authorized: true, persisted: true, decide: async (_active: AbortSignal) => true
        };
        const secrets = [...db.getDefaultGroup().allEntries()].flatMap(entry =>
            [...entry.fields.values()].filter((v): v is ProtectedValue => v instanceof ProtectedValue));
        const reads = secrets.map(value => spyOn(value, 'getBinary'));
        // Only trusted host code handles the signed scope. Neither side gets the other's pairing secret.
        const serve = () => serveUnlockedMember({
            transport, identity: f.approver, peerKey: f.memberNode.key, signal, route, current: () => true
        }, memberScope, origin, {
            mesh: approver.access,
            networkId, ownerKey, vaultId, rosterSignature, vaultOwnerKey, membership, database: () => state.unlocked ? db : undefined,
            authorized: scope => state.authorized && scope.id === memberScope.id,
            async verifyAccess() { if (!state.persisted) throw Error('Vault permission revoked'); },
            async confirm(request, pin, active) {
                prompts.push(request.origin);
                if (request.peerKey !== client.clientKey || pin.account !== login.username) throw Error('Wrong approval');
                return state.decide(active);
            }
        });
        const request = (site = origin, abort = signal) => requestMemberFill(channel, profile, clientScope, site, abort);
        async function extraField(operation: string) {
            const me = await identity(profile.keys);
            const pending = await makeRequest(clientScope, me, origin);
            try {
                const packet = { ...pending.request, operation };
                return await forwardRequest({
                    transport, identity: me, peerKey: f.node.key, signal, current: () => true,
                    route: await queryRoute(network, clientScope), timeoutMs: 2_000
                }, 'query', packet);
            } finally { pending.close(); }
        }
        const control = { ...channel, identity: f.issuer, signal, current: () => true };
        const replay = async () => sendControl({
            ...control, peerKey: f.node.key, route: await controlRoute(network, networkId, ownerKey, f.node.key, f.node.secret)
        }, { op: 'authorize', grant });
        return {
            prompts, ownerOffline, state, bus, request, serve, replay, grant, service, inbound, extraField,
            disableMemberMesh: approver.disable,
            withdrawVault: () => access.accept(withdrawn.list),
            revoke: () => owner.revokeDelegated(client, signal),
            withdraw: () => withdrawDelegation(control, grant, f.node.secret),
            edit: () => editDemoVault(db), unpair: f.unpair,
            reads: () => reads.reduce((count, read) => count + read.mock.calls.length, 0),
            close() {
                service.close();
                for (const read of reads) read.mockRestore();
                dispose();
            }
        };
    } catch (error) {
        dispose();
        throw error;
    }
}

test('native WebRTC through Headless reaches a second unlocked KDBX while the owner is offline', async () => {
    const channel = await loopback();
    try {
        const s = await scenario(channel);
        try {
            s.ownerOffline();
            const [result] = await Promise.all([s.request(), s.serve()]);
            expect(result).toEqual(login);
            expect(s.prompts).toEqual([origin]);
            expect(s.reads()).toBe(1);
            const frames = s.inbound.join(' ');
            expect(frames).toContain('"ciphertext"');
            for (const hidden of [origin, login.username, login.password, 'unrelated-demo-password',
                'provider-only-demo-field']) expect(frames).not.toContain(hidden);
        } finally { s.close(); }
    } finally { await channel.close(); }
}, 90_000);

test('a verified delegated query can wake the Member once without authorizing a fill', async () => {
    const wakes: RequestInit[] = [];
    const received = Promise.withResolvers<void>();
    const s = await scenario(undefined, undefined, init => { wakes.push(init); received.resolve(); });
    try {
        expect(wakes).toHaveLength(0);
        s.ownerOffline();
        s.state.decide = async () => { await received.promise; return false; };
        const [result] = await Promise.all([s.request(), s.serve()]);
        expect(result).toBeNull();
        expect(s.reads()).toBe(0);
        expect(wakes).toHaveLength(1);
        expect(wakes[0].body).toBeUndefined();
        expect(wakes[0].redirect).toBe('error');
        expect(s.prompts).toEqual([origin]);
    } finally { s.close(); }
}, 15_000);

test('denial consumes the grant and owner reconnect cannot re-install the spent authorization', async () => {
    const s = await scenario();
    try {
        s.ownerOffline();
        s.state.decide = async () => false;
        const [result] = await Promise.all([s.request(), s.serve()]);
        expect(result).toBeNull();
        expect(s.reads()).toBe(0);
        expect(s.prompts).toEqual([origin]);
        await expect(s.replay()).rejects.toThrow();
    } finally { s.close(); }
}, 15_000);

for (const action of ['lock', 'apply a signed vault withdrawal', 'revoke locally', 'lose persisted permission', 'edit', 'unpair Headless',
    'revoke from a reconnected owner', 'disconnect client', 'replace roster', 'disable Mesh on the approver']) {
    test(action + ' while the prompt is open prevents delivery and password access', async () => {
        const s = await scenario();
        try {
            s.ownerOffline();
            const client = new AbortController();
            let withdrawal: Promise<void> | undefined;
            s.state.decide = async active => {
                switch (action) {
                    case 'apply a signed vault withdrawal': await s.withdrawVault(); break;
                    case 'lock': s.state.unlocked = false; break;
                    case 'disable Mesh on the approver': s.disableMemberMesh(); break;
                    case 'revoke locally': s.state.authorized = false; break;
                    case 'lose persisted permission': s.state.persisted = false; break;
                    case 'edit': s.edit(); break;
                    case 'unpair Headless': await s.unpair(); break;
                    case 'revoke from a reconnected owner': withdrawal = s.withdraw(); await withdrawal; break;
                    case 'disconnect client': client.abort(); break;
                    case 'replace roster': s.service.close(); break;
                }
                if (['revoke from a reconnected owner', 'disconnect client', 'replace roster'].includes(action)) {
                    if (!active.aborted) await new Promise<void>(resolve =>
                        active.addEventListener('abort', () => resolve(), { once: true }));
                }
                return true;
            };
            const [result] = await Promise.allSettled([s.request(origin, client.signal), s.serve()]);
            expect(result.status === 'rejected' || result.value === null).toBe(true);
            expect(s.prompts).toEqual([origin]);
            if (action === 'revoke from a reconnected owner') {
                expect(withdrawal).toBeDefined();
                await withdrawal;
            }
            expect(s.reads()).toBe(0);
        } finally { s.close(); }
    }, 15_000);
}

test('owner cancels a live delegation before use and the same grant cannot be installed again', async () => {
    const s = await scenario();
    try {
        await s.revoke();
        await expect(s.replay()).rejects.toThrow();
        await expect(s.request(origin, AbortSignal.timeout(100))).rejects.toThrow();
        expect(s.prompts).toHaveLength(0);
        expect(s.reads()).toBe(0);
    } finally { s.close(); }
}, 15_000);

test('a different port or subdomain never opens a query channel and locked providers cannot serve', async () => {
    const s = await scenario();
    try {
        s.ownerOffline();
        const count = s.bus.endpoints.length;
        for (const site of ['https://sub.login.keewebx.test:8443', 'https://login.keewebx.test:8444']) {
            await expect(s.request(site)).rejects.toThrow();
        }
        expect(s.bus.endpoints).toHaveLength(count);
        s.state.unlocked = false;
        await expect(s.serve()).rejects.toThrow();
        // The deadline for an unanswered query starts after the signed handshake.
        // Keep a separate bound for setup and still require actual dispatch.
        const unanswered = new AbortController();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        s.bus.intercept(op => {
            if (op === 'query' && !timeout) timeout = setTimeout(() => unanswered.abort(), 250);
        });
        try {
            await expect(s.request(origin, AbortSignal.any([unanswered.signal, AbortSignal.timeout(5_000)]))).rejects.toThrow();
        } finally { clearTimeout(timeout); }
        expect(s.bus.sent).toContain('query');
        expect(s.prompts).toHaveLength(0);
        expect(s.reads()).toBe(0);
    } finally { s.close(); }
}, 15_000);

for (const right of ['storage-only', 'read', 'forward'] as const) {
    test('a network grant cannot turn ' + right + ' into permission to release passwords', async () => {
        const s = await scenario(undefined, [right]);
        try {
            s.ownerOffline();
            await expect(s.serve()).rejects.toThrow('Member access expired');
            expect(s.prompts).toHaveLength(0);
            expect(s.reads()).toBe(0);
        } finally { s.close(); }
    }, 15_000);
}

for (const operation of ['list', 'backup', 'sync', 'vault']) {
    test('signed Connect request cannot add a ' + operation + ' selector on the Headless route', async () => {
        const s = await scenario();
        try {
            s.ownerOffline();
            // Enrollment has its own "approve" frame. Only inspect the subsequent query.
            const start = s.bus.sent.length;
            await expect(s.extraField(operation)).rejects.toThrow();
            const exchange = s.bus.sent.slice(start);
            expect(exchange).toContain('query');
            expect(exchange).not.toContain('approve');
            expect(s.reads()).toBe(0);
        } finally { s.close(); }
    }, 15_000);
}
