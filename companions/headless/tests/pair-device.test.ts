import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { pairTemporary, type Pair, type PairReview } from '@keewebx/p2p/pairing';
import { link, me } from '../../../shared/p2p/tests/link';
import { defaultNetwork } from '../../../extensions/keewebx-mesh/services';
import { issueInvitation, pairingNetwork } from '../src/pair-device';
import { openProfile } from '../src/profile';

test('native pairing uses the same discovery services as Mesh without a relay grant', () => {
    expect(pairingNetwork().relays).toEqual(defaultNetwork().relays);
    expect(pairingNetwork().turn).toBeUndefined();
});

async function fixture(run: (directory: string) => Promise<void>) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'cli-pair-'));
    try { await run(join(root, 'device')); }
    finally { rmSync(root, { recursive: true, force: true }); }
}

async function setup(directory: string) {
    const profile = await openProfile(directory, true);
    const browser = await me();
    const wire = link();
    const networkId = nonce();
    const invite = Promise.withResolvers<string>();
    const approval = Promise.withResolvers<boolean>();
    const stop = new AbortController();
    const state: { localCode?: string; remoteCode?: string; saved?: Pair; review?: PairReview } = {};
    const result = issueInvitation(wire.transport, profile, {
        invite: invite.resolve,
        async confirm(code) { state.localCode = code; return approval.promise; }
    }, stop.signal, pairingNetwork(), 'Test node');
    const text = await invite.promise;
    const fields = JSON.parse(text);
    expect(fields).toHaveLength(4);
    expect(fields[0]).toBe('kwx4');
    for (const privateValue of ['headless', 'Test node', profile.local.publicKey]) {
        expect(text.includes(privateValue)).toBe(false);
    }
    return { profile, browser, networkId, wire, approval, stop, state, result, text };
}

async function scanAsOwner(directory: string) {
    const local = await setup(directory);
    const { wire, browser, networkId, state, text } = local;
    const scanner = await pairTemporary(wire.transport, browser, pairingNetwork(), text, {
        declaration: { role: 'owner', networkId, ownerKey: browser.publicKey, name: 'Test owner' },
        current: () => true, invite() {},
        compare(code, review) { state.remoteCode = code; state.review = review; },
        async paired(peer) { state.saved = peer; }, complete() {}, failed() {}
    });
    await wire.handshake();
    expect(!!state.localCode && state.localCode === state.remoteCode).toBe(true);
    expect(state.review).toMatchObject({ kind: 'backup', remote: { role: 'headless', name: 'Test node' } });
    return { ...local, scanner };
}

async function confirmTerminal(wire: ReturnType<typeof link>, approval: { resolve(accepted: boolean): void }) {
    approval.resolve(true);
    // The prompt releases its approval asynchronously. Wait until it reaches
    // the test transport, independent of host scheduling.
    const limit = performance.now() + 2000;
    while (!wire.queue.length && performance.now() < limit) await Bun.sleep(5);
    expect(wire.queue.length).toBeGreaterThan(0);
    await wire.drain();
}

test('a confirmed pairing can be reopened by the same device in a fresh process', () => fixture(async directory => {
    const { profile, browser, networkId, wire, approval, stop, state, result, scanner } = await scanAsOwner(directory);
    try {
        await scanner.accept();
        await wire.drain();
        expect(await profile.devices()).toHaveLength(0);
        expect(state.saved).toBeUndefined();
        await confirmTerminal(wire, approval);
        expect(await result).toBe('paired');
        const { saved } = state;

        const reopened = await openProfile(directory);
        expect(reopened.local.publicKey === profile.local.publicKey).toBe(true);
        const devices = await reopened.devices();
        expect(devices).toHaveLength(1);
        const [peer] = devices;
        expect(peer.key === browser.publicKey && peer.secret === saved?.secret).toBe(true);
        expect(saved?.key === reopened.local.publicKey).toBe(true);
        expect(peer.networkId).toBe(networkId);
        expect(saved?.networkId).toBe(networkId);
        expect(peer).toMatchObject({ ownerKey: browser.publicKey, roster: true });
        expect(saved).toMatchObject({ ownerKey: browser.publicKey, roster: true });
        await expect(reopened.save(peer, () => true)).rejects.toThrow();
        expect(await reopened.devices()).toHaveLength(1);

        const child = Bun.spawnSync([process.execPath, '--no-install', join(import.meta.dir, '../src/native.ts'),
            'devices', '--profile', directory], { timeout: 10000 });
        expect(child.exitCode).toBe(0);
        expect(child.stdout.toString()).toBe('Saved devices: 1.\n');
        expect(child.stderr.byteLength).toBe(0);
    } finally {
        stop.abort();
        scanner.stop();
    }
}));

test('terminal approval alone cannot enroll a node', () => fixture(async directory => {
    const { profile, wire, approval, stop, state, result, scanner } = await scanAsOwner(directory);
    try {
        await confirmTerminal(wire, approval);
        expect(await profile.devices()).toHaveLength(0);
        expect(state.saved).toBeUndefined();
        stop.abort();
        expect(await result).toBe('cancelled');
        expect(await profile.devices()).toHaveLength(0);
    } finally { stop.abort(); scanner.stop(); }
}));

test('declining the terminal prompt after owner confirmation stores nothing', () => fixture(async directory => {
    const { profile, wire, approval, stop, state, result, scanner } = await scanAsOwner(directory);
    try {
        await scanner.accept();
        await wire.drain();
        approval.resolve(false);
        expect(await result).toBe('cancelled');
        expect(await profile.devices()).toHaveLength(0);
        expect(state.saved).toBeUndefined();
    } finally { stop.abort(); scanner.stop(); }
}));

test('a member cannot claim a Headless node or trigger terminal approval', () => fixture(async directory => {
    const { profile, wire, browser, text, networkId, stop, state, result } = await setup(directory);
    const owner = await me();
    const scanner = await pairTemporary(wire.transport, browser, pairingNetwork(), text, {
        declaration: { role: 'member', networkId, ownerKey: owner.publicKey, name: 'Member' },
        current: () => true, invite() {},
        compare(code) { state.remoteCode = code; },
        async paired(peer) { state.saved = peer; }, complete() {}, failed() {}
    });
    try {
        await wire.handshake();
        expect(state.localCode).toBeUndefined();
        expect(state.remoteCode).toBeUndefined();
        expect(state.saved).toBeUndefined();
        expect(await profile.devices()).toHaveLength(0);
        expect(await result).not.toBe('paired');
    } finally { stop.abort(); scanner.stop(); }
}));

test('profiles keep legacy pairings and reject malformed network identifiers', () => fixture(async directory => {
    const profile = await openProfile(directory, true);
    const peer = { key: (await me()).publicKey, secret: nonce() };
    await expect(profile.save({ ...peer, networkId: 'invalid' }, () => true)).rejects.toThrow('invalid device network');
    expect(await profile.devices()).toEqual([]);
    await profile.save(peer, () => true);
    expect(await (await openProfile(directory)).devices()).toEqual([peer]);
}));

test('a node persists only its direct network owner and rejects mixed profiles', () => fixture(async directory => {
    const profile = await openProfile(directory, true);
    const key = (await me()).publicKey, other = (await me()).publicKey;
    const peer: Pair = { key, secret: nonce(), networkId: nonce(), ownerKey: key, roster: true };
    for (const invalid of [{ ...peer, ownerKey: other }, { ...peer, ownerKey: undefined },
        { ...peer, networkId: undefined }, { ...peer, roster: undefined }]) {
        await expect(profile.save(invalid, () => true)).rejects.toThrow('invalid device network');
    }
    await profile.save(peer, () => true);
    const reopened = await openProfile(directory);
    for (const second of [{ ...peer, key: other, ownerKey: other }, { key: other, secret: nonce() }]) {
        await expect(reopened.save(second, () => true)).rejects.toThrow('multiple device owners');
    }
    expect(await reopened.devices()).toEqual([peer]);
}));

test('aborting an invitation releases both discovery attempts without saving a peer', () => fixture(async directory => {
    const profile = await openProfile(directory, true);
    const wire = link();
    const stop = new AbortController();
    const result = await issueInvitation(wire.transport, profile, {
        invite() { stop.abort(); }, async confirm() { throw Error('unexpected prompt'); }
    }, stop.signal);
    expect(result).toBe('cancelled');
    expect(wire.endpoints).toHaveLength(2);
    expect(wire.endpoints.every(endpoint => endpoint.closed)).toBe(true);
    expect(await profile.devices()).toHaveLength(0);
}));

test('a missing or replaced profile never silently changes device identity', () => fixture(async directory => {
    await expect(openProfile(directory)).rejects.toThrow();
    const profile = await openProfile(directory, true);
    renameSync(directory, directory + '.original');
    await openProfile(directory, true);
    expect(profile.ensureCurrent).toThrow();
    const file = join(directory, 'identity.json');
    writeFileSync(file, 'invalid');
    await expect(openProfile(directory, true)).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe('invalid');
}));
