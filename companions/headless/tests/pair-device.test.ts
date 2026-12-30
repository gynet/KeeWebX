import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { pair, parseInvitation, type Pair } from '@keewebx/p2p/pairing';
import type { PairTransport } from '@keewebx/p2p/transport';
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

test('a confirmed pairing can be reopened by the same device in a fresh process', () => fixture(async directory => {
    const profile = await openProfile(directory, true);
    const browser = await me();
    const wire = link();
    const transport: PairTransport = {
        open: (...args) => ({ ...wire.transport.open(...args), liveCatalog: true })
    };
    const networkId = nonce();
    const invite = Promise.withResolvers<string>();
    const approval = Promise.withResolvers<boolean>();
    const stop = new AbortController();
    let localCode = '', remoteCode = '', saved: Pair | undefined;
    const result = issueInvitation(transport, profile, {
        invite: invite.resolve,
        async confirm(code) { localCode = code; return approval.promise; }
    }, stop.signal);
    const text = await invite.promise;
    expect(parseInvitation(text)).toMatchObject({ version: 'kwx3', role: 'headless' });
    const scanner = await pair(transport, browser, 'device', pairingNetwork(), text, {
        membership: { networkId, ownerKey: browser.publicKey }, role: 'browser',
        current: () => true, invite() {}, compare(code) { remoteCode = code; },
        async paired(peer) { saved = peer; }, complete() {}, failed() {}
    });
    try {
        await wire.handshake();
        expect(!!localCode && localCode === remoteCode).toBe(true);
        expect(await profile.devices()).toHaveLength(0);
        approval.resolve(true);
        // Approval enqueues the first frame asynchronously. Drain only after
        // it reaches the test transport, independent of host scheduling.
        const limit = performance.now() + 2000;
        while (!wire.queue.length && performance.now() < limit) await Bun.sleep(5);
        expect(wire.queue).toHaveLength(1);
        await wire.drain();
        expect(await result).toBe('paired');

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
