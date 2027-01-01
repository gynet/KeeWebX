import { expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nonce } from '@keewebx/crypto';
import { issueDeviceRoster } from '@keewebx/mesh';
import { HeadlessPush } from '../src/web-push';
import { nodeConfig } from '../src/node-config';
import { createConnectFixture } from './connect-fixture';

const endpoint = 'https://web.push.apple.com/fixture_00000000000';

test('Headless push is opt-in and requires Connect queries and a specific member key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'connect-push-'));
    const file = join(dir, 'settings.json');
    const read = (settings: object) => {
        writeFileSync(file, JSON.stringify(settings));
        return nodeConfig(['--config', file]);
    };
    try {
        expect(nodeConfig(['--dir', dir]).connectPushReceiver).toBeUndefined();
        const key = '04' + nonce() + nonce();
        expect(read({ connectQuery: true, connectPushReceiver: key }).connectPushReceiver).toBe(key);
        expect(() => read({ connectPushReceiver: key })).toThrow();
        for (const invalid of [true, endpoint, '*', nonce()]) {
            expect(() => read({ connectQuery: true, connectPushReceiver: invalid })).toThrow();
        }
    } finally { rmSync(dir, { recursive: true }); }
});

test('the configured member must subscribe on its own authenticated lease', async () => {
    using f = await createConnectFixture();
    const life = new AbortController();
    const roster = new AbortController();
    const fetch = mock(async () => new Response(null, { status: 201 }));
    const { node, browser, owner, member } = f;
    const push = await HeadlessPush.create({ localKey: node.key, receiverKey: browser.key,
        current: f.current, signal: life.signal, fetch });
    expect(push.publicKeyFor(browser.key)).toBeNull();
    push.bind(f.roster, [owner, member], roster.signal);
    expect(push.publicKeyFor(owner.key)).toBeNull();
    const key = push.publicKeyFor(browser.key);
    expect(key).toMatch(/^04[0-9a-f]{128}$/);
    expect(key).not.toBe(node.key);
    const subscription = { vapidPublicKey: key, endpoint };
    const wake = (key: string, signature = f.roster.signature) => push.wake(key, signature, nonce(), life.signal);
    expect(await wake(browser.key)).toBe('unbound');
    expect(push.subscribe(owner.key, subscription)).toBe(false);
    expect(push.subscribe(browser.key, { ...subscription, payload: 'extra' })).toBe(false);
    expect(push.subscribe(browser.key, { ...subscription, vapidPublicKey: node.key })).toBe(false);
    expect(push.subscribe(browser.key, { ...subscription, endpoint: 'https://example.test' })).toBe(false);
    expect(push.subscribe(browser.key, subscription)).toBe(true);
    expect(push.subscribe(browser.key, { ...subscription, endpoint: endpoint + 'changed' })).toBe(false);
    expect(await wake(owner.key)).toBe('revoked');
    expect(await wake(browser.key, nonce())).toBe('revoked');
    expect(fetch).not.toHaveBeenCalled();
    expect(await wake(browser.key)).toBe('accepted');
    expect(push.subscribe(browser.key, { vapidPublicKey: key, endpoint: null })).toBe(true);
    expect(push.subscribe(browser.key, subscription)).toBe(false);
    expect(await wake(browser.key)).toBe('revoked');
    expect(fetch).toHaveBeenCalledTimes(1);
});

test('roster cancellation blocks pending wakes and new admission requires a new subscription', async () => {
    using f = await createConnectFixture();
    const signal = new AbortController().signal;
    const active = new AbortController();
    const fetch = mock(async () => new Response(null, { status: 201 }));
    const key = f.member.key;
    const push = await HeadlessPush.create({ localKey: f.node.key, receiverKey: key, current: f.current, signal, fetch });
    push.bind(f.roster, [f.member], active.signal);
    const subscription = { vapidPublicKey: push.publicKeyFor(key), endpoint };
    expect(push.subscribe(key, subscription)).toBe(true);
    const work = push.wake(key, f.roster.signature, nonce(), signal);
    active.abort();
    expect(await work).toBe('revoked');
    const admission = nonce();
    const next = await issueDeviceRoster(f.issuer, f.roster.networkId, 2,
        f.roster.members.map(m => m.key === key ? { ...m, admission } : m));
    push.bind(next, [{ ...f.member, admission }], signal);
    expect(push.publicKeyFor(key)).toBeNull();
    expect(push.subscribe(key, subscription)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
});
