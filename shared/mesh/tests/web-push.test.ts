import { expect, mock, test } from 'bun:test';
import { decode } from '@keewebx/crypto';
import { createWebPushSender, generateWebPushIdentity, webPushAudience } from '../src/web-push';

const apple = 'https://web.push.apple.com/fixture_000000000000';
const mozilla = 'https://updates.push.services.mozilla.com/wpush/v2/fixture_000000000000';
const fcm = 'https://fcm.googleapis.com/fcm/send/fixture_0000:synthetic_000000000';
const accepted = () => new Response(null, { status: 201 });

test('only canonical Apple, Mozilla and FCM endpoints are allowed', () => {
    for (const endpoint of [apple, mozilla, fcm]) {
        expect(webPushAudience(endpoint)).toBe(new URL(endpoint).origin);
        for (const unsafe of [endpoint.replace('https:', 'http:'), endpoint.replace('.com/', '.com.host.test/'),
            endpoint.replace('.com/', '.com:443/'), endpoint.replace('://', '://user@'),
            endpoint + '?extra', endpoint + '#fragment', endpoint + '%2f', endpoint + '/..', endpoint + '\n']) {
            expect(() => webPushAudience(unsafe)).toThrow();
        }
    }
    for (const unsafe of ['https://127.0.0.1/fixture_000000000000', fcm.replace('send/', 'other/'),
        mozilla.replace('/v2/', '/v1/'), apple + '/extra', fcm + ':extra']) {
        expect(() => webPushAudience(unsafe)).toThrow();
    }
});

test('distinct nonextractable keys sign bodyless wakes for the endpoint origin only', async () => {
    const keys = new Set<string>();
    for (const endpoint of [apple, mozilla, fcm]) {
        const identity = await generateWebPushIdentity();
        keys.add(identity.applicationServerKey);
        expect(identity.privateKey.extractable).toBe(false);
        const send = mock(async (_url: string, _init: RequestInit) => accepted());
        const now = Date.now();
        const sender = createWebPushSender(identity, { fetch: send, now: () => now });
        expect(() => createWebPushSender(identity, { fetch: send })).toThrow();
        expect(await sender.wake('one')).toBe('unbound');
        sender.bind(endpoint);
        sender.bind(endpoint);
        expect(() => sender.bind(endpoint + 'extra')).toThrow();
        expect(await sender.wake('event-private')).toBe('accepted');
        expect(send).toHaveBeenCalledTimes(1);
        const [url, init] = send.mock.calls[0];
        expect(url).toBe(endpoint);
        expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit',
            referrerPolicy: 'no-referrer', cache: 'no-store' });
        expect(init.body).toBeUndefined();
        const headers = new Headers(init.headers);
        expect([...headers.keys()].sort()).toEqual(['authorization', 'ttl']);
        expect(headers.get('TTL')).toBe('30');
        const [, jwt, key] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(headers.get('Authorization')!)!;
        expect(key).toBe(identity.applicationServerKey);
        const [head, payload, signature] = jwt.split('.');
        expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ alg: 'ES256', typ: 'JWT' });
        expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
            sub: 'https://keewebx.app', aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 60
        });
        const publicKey = await crypto.subtle.importKey('raw', decode(identity.vapidPublicKey, 65),
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey,
            Buffer.from(signature, 'base64url'), new TextEncoder().encode(head + '.' + payload))).toBe(true);
    }
    expect(keys.size).toBe(3);
});

test('overlap, duplicate, throttle, cancellation and permanent revocation never queue retries', async () => {
    let time = Date.now();
    const send = mock(async () => accepted());
    const sender = createWebPushSender(await generateWebPushIdentity(), { fetch: send, now: () => time });
    sender.bind(apple);
    const first = sender.wake('one');
    expect(await sender.wake('one')).toBe('duplicate');
    expect(await sender.wake('two')).toBe('throttled');
    expect(await first).toBe('accepted');
    expect(await sender.wake('two')).toBe('throttled');
    time += 30_000;
    expect(await sender.wake('one')).toBe('duplicate');
    const cancel = new AbortController();
    const second = sender.wake('two', cancel.signal);
    cancel.abort();
    expect(await second).toBe('revoked');
    time += 30_000;
    const third = sender.wake('three');
    sender.revoke();
    expect(await third).toBe('revoked');
    expect(await sender.wake('four')).toBe('revoked');
    expect(() => sender.bind(apple)).toThrow();
    expect(send).toHaveBeenCalledTimes(1);
});

test('mismatched keys and a grant lost during signing prevent transport', async () => {
    const send = mock(async () => accepted());
    const first = await generateWebPushIdentity();
    const second = await generateWebPushIdentity();
    const stale = createWebPushSender({ ...first, privateKey: second.privateKey }, { fetch: send });
    stale.bind(apple);
    expect(await stale.wake('one')).toBe('failed');
    let current = true;
    const sender = createWebPushSender(first, { fetch: send, current: () => current });
    sender.bind(apple);
    const sending = sender.wake('two');
    current = false;
    expect(await sending).toBe('revoked');
    expect(send).not.toHaveBeenCalled();
});

test('404 and 410 retire the subscription, other failures are generic', async () => {
    for (const status of [404, 410, 307, 503]) {
        const send = mock(async () => new Response(null, { status }));
        const sender = createWebPushSender(await generateWebPushIdentity(), { fetch: send });
        sender.bind(mozilla);
        const gone = status === 404 || status === 410;
        expect(await sender.wake('first')).toBe(gone ? 'gone' : 'failed');
        expect(await sender.wake('second')).toBe(gone ? 'gone' : 'throttled');
        expect(send).toHaveBeenCalledTimes(1);
    }
});

test('native fetch rejects 307 before forwarding, including a same-origin hop', async () => {
    let hops = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
        if (new URL(request.url).pathname === '/hop') { hops++; return accepted(); }
        return new Response(null, { status: 307, headers: { Location: '/hop' } });
    } });
    try {
        const sender = createWebPushSender(await generateWebPushIdentity(), {
            fetch: (_url, init) => fetch(server.url, init)
        });
        sender.bind(fcm);
        expect(await sender.wake('redirect')).toBe('failed');
        expect(hops).toBe(0);
    } finally { server.stop(true); }
});
