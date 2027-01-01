import { expect, test } from 'bun:test';
import { isDigest, nonce } from '@keewebx/crypto';
import {
    isConnectLoginSite, isTemporaryInvitation, pairTemporary, parseInvitation,
    type Pair, type PairDeclaration, type PairFailure, type PairReview, type TemporaryPairEvents
} from '../src/pairing';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import { link, me, network } from './link';

const site = 'https://login.example.org';
type Role = PairDeclaration['role'];

async function pending(first: Role, second: Role, allowed?: TemporaryPairEvents['connectOrigin'],
    disabled = false, origin = site) {
    const wire = link();
    const keys = await Promise.all([me(), me()]);
    const roles = [first, second];
    const ownerKey = (keys[roles.indexOf('owner')] ?? await me()).publicKey;
    const networkId = nonce();
    const jobs: Awaited<ReturnType<typeof pairTemporary>>[] = [];
    const events: TemporaryPairEvents[] = [];
    const codes: string[] = [], reviews: PairReview[] = [], saved: Pair[] = [];
    const complete: number[] = [], failed: (PairFailure | undefined)[] = [];
    const refused: (Role | undefined)[] = [];
    let invite = '';
    for (const [i, role] of roles.entries()) {
        const name = i ? 'Scanner' : 'Issuer';
        const declaration: PairDeclaration = role === 'connect' ? { role, origin } :
            role === 'member' || role === 'owner' ? { role, name, ownerKey, networkId } : { role, name };
        events[i] = {
            declaration, connectOrigin: role === 'owner' ? allowed : undefined,
            connectDisabled: role === 'owner' && disabled,
            current: () => true,
            invite(text) { invite = text; },
            compare(code, review) { codes[i] = code; reviews[i] = review; },
            async paired(pair, review) { expect(review).toBe(reviews[i]); saved[i] = pair; },
            complete() { complete.push(i); },
            failed(reason, role) { failed.push(reason); refused[i] = role; }
        };
        jobs.push(await pairTemporary(wire.transport, keys[i], network, i ? invite : undefined, events[i]));
    }
    return {
        jobs, wire, events, keys, ownerKey, networkId, invite, codes, reviews, saved, failed, complete, refused,
        [Symbol.dispose]() { jobs.forEach(job => job.stop()); }
    };
}

test('only a canonical four-field temporary QR can start discovery and it cannot enter legacy pairing', async () => {
    using session = await pending('owner', 'applicant');
    const { invite, keys, events } = session;
    const [version, expiry, secret, issuer] = JSON.parse(invite);
    expect(version).toBe('kwx4');
    expect(isTemporaryInvitation(invite)).toBe(true);
    expect(JSON.parse(invite)).toHaveLength(4);
    expect(() => parseInvitation(invite)).toThrow();
    const wire = link();
    for (const invalid of [
        ' ' + invite, invite.slice(1), '{}', 'x'.repeat(256),
        ['kwx2', expiry, secret, issuer], ['kwx3', expiry, secret, issuer, 'headless', null],
        [version, expiry, secret], [version, expiry, secret, issuer, 'owner'],
        [version, expiry, secret, issuer, 'connect', site], [version, expiry, secret, 'bad'],
        [version, expiry, 'bad', issuer], [version, Date.now() - 1, secret, issuer],
        [version, Date.now() + 660_000, secret, issuer], [version, String(expiry), secret, issuer]
    ]) {
        const text = typeof invalid === 'string' ? invalid : JSON.stringify(invalid);
        expect(isTemporaryInvitation(text)).toBe(false);
        await expect(pairTemporary(wire.transport, keys[1], network, text, events[1])).rejects.toThrow();
    }
    expect(wire.endpoints).toHaveLength(0);
});

for (const [directory, client, kind] of [
    ['owner', 'applicant', 'membership'], ['member', 'applicant', 'request'],
    ['owner', 'headless', 'backup'], ['owner', 'connect', 'connect']
] as const) {
    test.each(['client', 'directory'])(`${kind} binds both signed declarations and waits for mutual approval (%s shows QR)`,
        async issuer => {
            const clientShows = issuer === 'client';
            using session = await pending(clientShows ? client : directory, clientShows ? directory : client,
                kind === 'connect' ? site : undefined);
            const { wire, jobs, keys, events, ownerKey, networkId, invite, codes, reviews, saved, complete, failed } = session;
            expect(invite).not.toContain(networkId);
            expect(invite).not.toContain(ownerKey);
            expect(invite).not.toContain(site);
            expect(reviews).toEqual([]);
            await wire.handshake();
            expect(codes[0]).toMatch(/^[A-F0-9]{10}$/);
            expect(codes[0]).toBe(codes[1]);
            for (const i of [0, 1]) {
                expect(reviews[i]).toMatchObject({
                    kind, networkId, ownerKey, key: keys[1 - i].publicKey,
                    local: events[i].declaration, remote: events[1 - i].declaration
                });
                expect(reviews[i].origin).toBe(kind === 'connect' ? site : undefined);
                expect(Object.isFrozen(reviews[i])).toBe(true);
                expect(Object.isFrozen(reviews[i].remote)).toBe(true);
            }
            expect(saved).toEqual([]);
            const first = clientShows ? 1 : 0;
            await jobs[first].accept();
            await wire.drain();
            expect(saved).toEqual([]);
            expect(complete).toEqual([]);
            await jobs[1 - first].accept();
            await wire.step(); // Deliver the second consent. No commit has reached either device yet.
            expect(saved).toEqual([]);
            await wire.drain();
            wire.endpoints[2].events.closed();
            expect(failed).toEqual([]);
            expect(complete.sort()).toEqual([0, 1]);
            expect(isDigest(saved[0].secret)).toBe(true);
            expect(saved[0].secret).toBe(saved[1].secret);
            expect(invite).not.toContain(saved[0].secret);
            for (const i of [0, 1]) {
                const peer = { key: keys[1 - i].publicKey, secret: saved[0].secret };
                expect(saved[i]).toEqual(kind === 'membership' || kind === 'backup'
                    ? { ...peer, roster: true, networkId, ownerKey } : peer);
            }
        });
}

test('unsupported role combinations cannot proceed to review or persistence', async () => {
    for (const [first, second] of [
        ['member', 'headless'], ['connect', 'member'], ['headless', 'connect'],
        ['applicant', 'applicant'], ['applicant', 'headless'], ['owner', 'member']
    ] as const) {
        using session = await pending(first, second);
        await session.wire.handshake();
        expect(session.failed).toContain('different-network');
        expect(session.reviews).toEqual([]);
        expect(session.saved).toEqual([]);
    }
});

test('Connect requires a locally enabled, exact HTTPS origin on the owner', async () => {
    for (const allowed of [undefined, 'https://login.example.org.evil.example', 'https://login.example.org:8443']) {
        using session = await pending('connect', 'owner', allowed);
        await session.wire.handshake();
        expect(session.failed).toContain('different-network');
        expect(session.refused[1]).toBe('connect');
        expect(session.reviews[1]).toBeUndefined();
        expect(session.saved).toEqual([]);
    }
});

test('Connect site policy admits only canonical HTTPS DNS origins outside reserved KeeWebX hosts', () => {
    for (const valid of [site, site + ':8443', 'https://accounts.example.co.uk', 'https://mykeewebx.app']) {
        expect(isConnectLoginSite(valid)).toBe(true);
    }
    for (const invalid of [
        'https://keewebx.app', 'https://beta.keewebx.app', 'https://a.b.keewebx.app',
        'https://localhost', 'https://127.0.0.1', 'https://[::1]', 'http://login.example.org',
        'https://name@login.example.org', 'https://Login.example.org', 'https://bad_.example.org',
        'https://-bad.example.org', 'https://login..example.org', 'https://login.example.org.',
        site + ':443', site + '/', site + '/login', site + '?query', site + '#fragment',
        'https://' + 'a'.repeat(64) + '.org', 'https://' + 'a.'.repeat(76) + 'org'
    ]) expect(isConnectLoginSite(invalid)).toBe(false);
});

test.each(['owner', 'connect'] as const)('site policy checks the signed origin before both devices approve (%s shows QR)',
    async issuer => {
        const seen: string[] = [];
        const origin = site + ':8443';
        using session = await pending(issuer, issuer === 'owner' ? 'connect' : 'owner', value => {
            seen.push(value);
            return isConnectLoginSite(value) && value === origin;
        }, false, origin);
        const { wire, jobs, invite, reviews, codes, saved, ownerKey } = session;
        expect(invite).not.toContain(origin);
        expect(seen).toEqual([]);
        await wire.handshake();
        expect(seen).toEqual([origin]);
        expect(codes[0]).toMatch(/^[A-F0-9]{10}$/);
        expect(codes[0]).toBe(codes[1]);
        for (const review of reviews) expect(review).toMatchObject({ kind: 'connect', origin, ownerKey });
        await jobs[0].accept();
        await wire.drain();
        expect(saved).toEqual([]);
        await jobs[1].accept();
        await wire.drain();
        expect(saved).toHaveLength(2);
        for (const peer of saved) expect(Object.keys(peer).sort()).toEqual(['key', 'secret']);
    });

test('a site policy may deny an otherwise valid site and cannot implicitly allow the pinned demo', async () => {
    const demo = 'https://beta.keewebx.app';
    for (const origin of [site, demo]) {
        using session = await pending('connect', 'owner', candidate =>
            isConnectLoginSite(candidate) && candidate !== site, false, origin);
        await session.wire.handshake();
        expect(session.refused[1]).toBe('connect');
        expect(session.reviews[1]).toBeUndefined();
        expect(session.saved).toEqual([]);
    }
    using pinned = await pending('connect', 'owner', demo, false, demo);
    await pinned.wire.handshake();
    expect(pinned.reviews[1].origin).toBe(demo);
    expect(pinned.codes[0]).toBe(pinned.codes[1]);
});

test('the disabled setting only affects Connect and never changes a regular pairing', async () => {
    for (const client of ['applicant', 'headless'] as const) {
        using session = await pending('owner', client, undefined, true);
        await session.wire.handshake();
        expect(session.codes).toHaveLength(2);
        for (const job of session.jobs) await job.accept();
        await session.wire.drain();
        expect(session.saved).toHaveLength(2);
        expect(session.failed).toEqual([]);
    }
});

test('a lost refusal closes within the drain window without saving or accepting another declaration', async () => {
    using clock = deadlineClock();
    using session = await pending('owner', 'connect', undefined, true);
    await session.wire.handshake();
    expect(session.failed).toEqual(['connect-disabled']);
    expect(session.reviews[0]).toBeUndefined();
    clock.advance(2000);
    expect(session.failed).toEqual(['connect-disabled', 'different-network']);
    expect(session.refused[0]).toBe('connect');
    expect(session.saved).toEqual([]);
    expect(session.wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
});

test('invalid owner and member declarations fail locally before issuing any code', async () => {
    using session = await pending('owner', 'applicant');
    const { keys, ownerKey, networkId, events } = session;
    const wire = link();
    const directory = { name: 'Test', networkId, ownerKey };
    for (const declaration of [
        { ...directory, role: 'owner', ownerKey: keys[1].publicKey },
        { ...directory, role: 'member' }, { ...directory, role: 'owner', networkId: 'unknown' },
        { role: 'connect', origin: 'http://login.example.org' }, { role: 'connect', origin: site + '/form' }
    ] as const) {
        await expect(pairTemporary(wire.transport, keys[0], network, undefined, { ...events[0], declaration })).rejects.toThrow();
    }
    await expect(pairTemporary(wire.transport, keys[1], network, undefined, {
        ...events[1], connectOrigin: site
    })).rejects.toThrow();
    await expect(pairTemporary(wire.transport, keys[1], network, undefined, {
        ...events[1], declaration: { ...directory, role: 'member' }, connectOrigin: isConnectLoginSite
    })).rejects.toThrow('owner required');
    await expect(pairTemporary(wire.transport, keys[1], network, undefined, {
        ...events[1], connectDisabled: true
    })).rejects.toThrow();
    await expect(pairTemporary(wire.transport, keys[0], network, undefined, {
        ...events[0], connectOrigin: site, connectDisabled: true
    })).rejects.toThrow();
    expect(wire.endpoints).toHaveLength(0);
});

test('two scanners with a copied invitation cannot replace its issuer', async () => {
    using session = await pending('owner', 'applicant');
    const wire = link();
    const { keys, events, invite } = session;
    const a = await pairTemporary(wire.transport, keys[1], network, invite, events[1]);
    const other = await me();
    const b = await pairTemporary(wire.transport, other, network, invite, {
        ...events[0], declaration: { role: 'owner', networkId: nonce(), ownerKey: other.publicKey, name: 'Other' }
    });
    try {
        await expect(wire.handshake()).rejects.toThrow('issuer');
        expect(session.reviews).toEqual([]);
        expect(session.saved).toEqual([]);
    } finally { a.stop(); b.stop(); }
});

test('changes to the signed role in transit fail before either device displays a code', async () => {
    using session = await pending('headless', 'owner');
    const { wire } = session;
    const [issuer, , scanner] = wire.endpoints;
    const a = nonce(), b = nonce();
    await issuer.events.connected(a, b);
    await scanner.events.connected(b, a);
    while (wire.queue[0].frame[0] !== 'data') await wire.step();
    const frame = wire.queue[0].frame;
    expect(frame.slice(3, 5)).toEqual(['declare', 'headless']);
    frame[4] = 'applicant';
    await expect(wire.step()).rejects.toThrow();
    expect(session.codes).toEqual([]);
    expect(session.saved).toEqual([]);
});

test('a changed signed site never reaches the owner policy or comparison screen', async () => {
    const seen: string[] = [];
    using session = await pending('connect', 'owner', origin => {
        seen.push(origin);
        return isConnectLoginSite(origin);
    });
    const { wire } = session;
    const [issuer, , scanner] = wire.endpoints;
    const a = nonce(), b = nonce();
    await issuer.events.connected(a, b);
    await scanner.events.connected(b, a);
    while (wire.queue[0].frame[0] !== 'data') await wire.step();
    const frame = wire.queue[0].frame;
    expect(frame.slice(3, 6)).toEqual(['declare', 'connect', site]);
    frame[5] = 'https://other.example.org';
    await expect(wire.step()).rejects.toThrow();
    expect(seen).toEqual([]);
    expect(session.codes).toEqual([]);
    expect(session.saved).toEqual([]);
});

test.each(['stop', 'refuse', 'stale'])('a pending confirmation can be revoked before consent (%s)', async mode => {
    using session = await pending('owner', 'applicant');
    const { jobs, wire, events, saved, complete } = session;
    await wire.handshake();
    await jobs[1].accept();
    await wire.drain();
    const decision = Promise.withResolvers<boolean>();
    events[0].beforeAccept = () => decision.promise;
    const confirming = jobs[0].accept();
    if (mode === 'stop') jobs[0].stop();
    if (mode === 'stale') events[0].current = () => false;
    decision.resolve(mode !== 'refuse');
    await confirming;
    await wire.drain();
    expect(saved).toEqual([]);
    expect(complete).toEqual([]);
    expect(wire.endpoints[0].closed).toBe(true);
});

test('a delayed decision cannot send consent once the invitation expires, even before timers fire', async () => {
    using clock = deadlineClock();
    using session = await pending('owner', 'applicant');
    await session.wire.handshake();
    await session.jobs[1].accept();
    await session.wire.drain();
    const decision = Promise.withResolvers<boolean>();
    session.events[0].beforeAccept = () => decision.promise;
    const confirming = session.jobs[0].accept();
    clock.sleep(600_000);
    decision.resolve(true);
    await confirming;
    expect(session.failed).toContain('expired');
    expect(session.wire.queue).toHaveLength(0);
    expect(session.saved).toEqual([]);
});

test.each(['client', 'owner'])('Connect review expires after two minutes (%s shows QR)',
    async issuer => {
        const clientShows = issuer === 'client';
        using clock = deadlineClock();
        using session = await pending(clientShows ? 'connect' : 'owner', clientShows ? 'owner' : 'connect', site);
        await session.wire.handshake();
        expect(JSON.parse(session.invite)[1] - Date.now()).toBe(clientShows ? 120_000 : 600_000);
        expect(session.reviews.map(r => r.expiry - Date.now())).toEqual([120_000, 120_000]);
        await session.jobs[0].accept();
        await session.wire.drain();
        clock.advance(120_000);
        await session.jobs[1].accept();
        expect(session.failed).toContain('expired');
        expect(session.saved).toEqual([]);
        expect(session.complete).toEqual([]);
    });
