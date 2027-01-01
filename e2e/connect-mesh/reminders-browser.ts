// Trusted loopback popup fixture. Only the provider response is simulated.
// Never return keys, subscriptions or authorization headers to the test driver.
import { browserScope, type ConnectProfile } from '../../shared/connect/src/mesh/client';
import { readOffer, readReply } from '../../shared/connect/src/mesh/reminders';
import { check, decode, generateIdentity, hex, identity, nonce } from '../../shared/crypto/src';
import { forgetPairing, loadProfile, readReminders, rememberSite, saveProfile, siteProfile }
    from '../../extensions/connect/client/mesh/profile-store';
import { SiteReminders } from '../../scripts/connect-sites/reminders';

const legacySite = 'https://login.example.test';
const apple = 'https://web.push.apple.com/fixture_00000000001';
const mozilla = 'https://updates.push.services.mozilla.com/wpush/v2/fixture_00000000002';
const calls: { url: string; init: RequestInit }[] = [];
const receipts: string[] = [];
let violation = '';
addEventListener('securitypolicyviolation', (event: SecurityPolicyViolationEvent) => { violation = event.effectiveDirective; });

async function fixture(origin: string): Promise<ConnectProfile> {
    const keys = await generateIdentity();
    return { keys, link: {
        origin, networkId: nonce(), admission: nonce(), secret: nonce(),
        clientKey: (await identity(keys)).publicKey,
        ownerKey: (await identity(await generateIdentity())).publicKey
    } };
}

async function rejected(action: Promise<unknown>) {
    try { await action; } catch { return; }
    throw Error('Stale or unauthorized edit succeeded');
}

function popup(profile: ConnectProfile, keys: string[], withTransport = true) {
    return new SiteReminders(profile, { keys }, () => true, key => receipts.push(key),
        new AbortController().signal, withTransport ? async (url, init) => {
            calls.push({ url, init });
            return new Response(null, { status: url === mozilla ? 410 : 201 });
        } : undefined);
}

function bytes(input: string) {
    return Uint8Array.from(atob(input.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}

async function verify(index: number, endpoint: string, publicKey: string) {
    const request = calls[index];
    check(request?.url === endpoint, 'Unexpected push destination');
    const { method, body, credentials, redirect, referrerPolicy } = request.init;
    check(method === 'POST' && body === undefined && credentials === 'omit' && redirect === 'error' &&
        referrerPolicy === 'no-referrer', 'Unsafe request');
    const headers = new Headers(request.init.headers);
    check([...headers.keys()].sort().join() === 'authorization,ttl' && headers.get('TTL') === '30', 'Unexpected headers');
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(headers.get('Authorization') ?? '');
    check(match && hex(bytes(match[4]).buffer) === publicKey, 'Wrong sender');
    const claims = JSON.parse(new TextDecoder().decode(bytes(match[2])));
    check(claims.aud === new URL(endpoint).origin && claims.exp === Math.floor(Date.now() / 1000) + 60 &&
        Object.keys(claims).sort().join() === 'aud,exp,sub', 'Unexpected VAPID claims');
    const key = await crypto.subtle.importKey('raw', decode(publicKey, 65),
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    check(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes(match[3]),
        new TextEncoder().encode(match[1] + '.' + match[2])), 'Invalid Web Push signature');
}

async function pair() {
    const profile = await fixture(browserScope);
    const owner = profile.link.ownerKey;
    const second = (await identity(await generateIdentity())).publicKey;
    const keys = [owner, second];
    await rememberSite(profile);
    await rememberSite(profile, keys);
    const client = popup(await loadProfile(browserScope), keys);
    check(!await client.offer(profile.link.clientKey), 'Offered outside the directory');
    const first = readOffer(await client.offer(owner));
    const next = readOffer(await client.offer(second));
    check(first.type === 'userscript' && first.vapidPublicKey !== next.vapidPublicKey &&
        first.vapidPublicKey !== profile.link.clientKey, 'Sender keys must be independent');
    const reply = { name: 'Phone', endpoint: apple, expires: Date.now() + 60_000, vapidPublicKey: first.vapidPublicKey };
    await rejected(client.remember(second, reply));
    await client.remember(owner, readReply({ ...reply, endpoint: 'https://example.test/fixture_00000000001' }));
    check(!(await client.targets()).length, 'Untrusted provider became eligible');
    await client.remember(owner, readReply({ ...reply, expires: Date.now() + 8 * 86400_000 }));
    check(!(await client.targets()).length, 'Excessive reminder lifetime accepted');
    await client.remember(owner, readReply(reply));
    await client.remember(owner, readReply({ ...reply, endpoint: null, expires: 0 }));
    check(!(await client.targets()).length, 'Withdrawn subscription retained');
    await client.remember(owner, readReply(reply));
    await client.remember(second, readReply({ ...reply, name: 'Tablet', endpoint: mozilla,
        vapidPublicKey: next.vapidPublicKey }));
    const records = await readReminders(profile);
    check(records[owner].privateKey.extractable === false && !calls.length, 'Unexpected key export or automatic send');
    await rejected(crypto.subtle.exportKey('jwk', records[owner].privateKey));
}

async function wake() {
    const profile = await loadProfile(browserScope);
    const owner = profile.link.ownerKey;
    const records = await readReminders(profile);
    const keys = Object.keys(records);
    const second = keys.find(key => key !== owner);
    check(second && keys.length === 2, 'Missing saved provider after reload');
    const client = popup(profile, keys);
    check((await client.offer(owner))?.vapidPublicKey === records[owner].vapidPublicKey &&
        (await client.targets()).length === 2, 'Subscription changed after reload');
    const denied = popup(profile, keys);
    denied.received(second);
    check(receipts.length === 1 && receipts[0] === second && !(await denied.targets()).length &&
        await denied.wake(owner) === 'revoked', 'Receipt failed to stop reminders');
    const disabled = popup(profile, keys, false);
    check(!await disabled.offer(owner) && !(await disabled.targets()).length &&
        await disabled.wake(owner) === 'revoked' && !calls.length, 'Missing transport must fail closed');
    const waiting = popup(profile, keys);
    const pending = waiting.wake(owner);
    waiting.received(owner);
    check(['unbound', 'revoked'].includes(await pending) && !calls.length, 'Receipt lost a race with storage');
    const results = await Promise.all([client.wake(owner), popup(profile, keys).wake(owner)]);
    check(results.sort().join() === 'accepted,throttled' && calls.length === 1, 'Concurrent send slot was not atomic');
    check(await client.wake(owner) === 'duplicate', 'Duplicate wake accepted');
    await verify(0, apple, records[owner].vapidPublicKey);
    check(await popup(profile, keys).wake(second) === 'gone', '410 was not retired');
    await verify(1, mozilla, records[second].vapidPublicKey);
    check(!(await readReminders(profile))[second].target && await popup(profile, keys).wake(second) === 'unbound',
        'Retired endpoint is still usable');
}

async function retire() {
    const old = await loadProfile(browserScope);
    const key = old.link.ownerKey;
    const original = (await readReminders(old))[key];
    check(original.target && original.target.expires <= Date.now(), 'Fixture did not expire');
    const stale = popup(old, [key]);
    check(!(await stale.targets()).length && await popup(old, [key]).wake(key) === 'unbound', 'Expired endpoint reused');
    const reply = { ...original.target, expires: Date.now() + 60_000, vapidPublicKey: original.vapidPublicKey };
    await stale.remember(key, reply);
    await forgetPairing(old);
    await rejected(stale.remember(key, reply));
    check(!await siteProfile(legacySite), 'Late reply restored forgotten pairing');
    const replacement = await fixture(browserScope);
    await rememberSite(replacement);
    await rememberSite(replacement, [key]);
    await rejected(stale.remember(key, reply));
    await rejected(forgetPairing(old));
    check(await stale.wake(key) === 'unbound', 'Replaced pairing sent a wake');
    const updated = popup(replacement, [key]);
    const offer = readOffer(await updated.offer(key));
    check(offer.vapidPublicKey !== original.vapidPublicKey && !(await updated.targets()).length, 'Key reused across pairings');
    await updated.remember(key, { ...reply, vapidPublicKey: offer.vapidPublicKey });
    await rememberSite(replacement, []);
    check(!(await readReminders(replacement))[key], 'Removed provider retained its grant');
    await rejected(updated.remember(key, { ...reply, vapidPublicKey: offer.vapidPublicKey }));
    await forgetPairing(replacement);
    const legacy = await fixture(legacySite);
    await saveProfile(legacy);
    const legacyClient = popup(await loadProfile(legacySite), [legacy.link.ownerKey]);
    check((await siteProfile(legacySite))?.link.admission === legacy.link.admission &&
        !await siteProfile('https://other.example.test'), 'Legacy scope changed');
    check(!await legacyClient.offer(legacy.link.ownerKey) && !(await legacyClient.targets()).length &&
        await legacyClient.wake(legacy.link.ownerKey) === 'revoked', 'Legacy profile gained reminder privileges');
    await forgetPairing(legacy);
    check(calls.length === 2, 'Unexpected additional transport attempt');
}

Object.assign(window, { async runReminders(phase: string) {
    if (phase === 'pair') await pair();
    else if (phase === 'wake') await wake();
    else if (phase === 'retire') await retire();
    else throw Error('Unknown phase');
    check(!violation, 'Unexpected CSP violation ' + violation);
} });
