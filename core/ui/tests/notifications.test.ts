import { afterEach, expect, mock, test } from 'bun:test';
import {
    activeSubscription, canNotify, disableNotifications, enableNotifications, observeSender, pruneNotificationPeers,
    notificationWake, senderHint, testNotification, type NotificationPeer
} from '../src/extension-host/notifications';

const peer = { networkId: 'mesh', ownerKey: 'owner', clientKey: 'client', admission: 'one' };
const other = { ...peer, admission: 'two' };
const current = () => true;
const original = ['window', 'document', 'navigator', 'Notification', 'PushManager', 'localStorage', 'isSecureContext']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);

afterEach(() => {
    for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
});

async function publicKey() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const bytes = await crypto.subtle.exportKey('raw', keys.publicKey);
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

function setup() {
    const storage = new Map<string, string>();
    const root = { scope: 'https://example.test/app/', unregister: mock(async () => true) };
    const scopes = new Map<string, ReturnType<typeof worker>>();
    const activation = { isActive: true };
    const permission = { permission: 'granted', requestPermission: mock(async (): Promise<string> => permission.permission) };
    const showNotification = mock(async (_title: string, _options: NotificationOptions) => {});
    const subscribe = mock((_options: PushSubscriptionOptionsInit) => {});
    function worker(scope: string) {
        let sub: { options: PushSubscriptionOptionsInit; endpoint: string; expirationTime: number | null;
            unsubscribe(): Promise<boolean> } | null = null;
        return {
            scope, active: { state: 'activated' }, showNotification,
            unregister: mock(async () => scopes.delete(scope)),
            pushManager: {
                getSubscription: mock(async () => sub),
                async subscribe(options: PushSubscriptionOptionsInit) {
                    subscribe(options);
                    sub = { options, expirationTime: null, endpoint: 'https://push.example.test/private',
                        unsubscribe: mock(async () => { sub = null; return true; }) };
                    return sub;
                }
            }
        };
    }
    const serviceWorker = {
        getRegistration: mock(async (scope: string) => scopes.get(scope) ?? root),
        register: mock(async (_url: URL, { scope }: { scope: string }) => {
            if (!scopes.has(scope)) scopes.set(scope, worker(scope));
            return scopes.get(scope)!;
        })
    };
    const env = {
        window: new EventTarget(), document: { baseURI: root.scope }, navigator: { serviceWorker, userActivation: activation },
        Notification: permission, PushManager: {}, isSecureContext: true,
        localStorage: {
            get length() { return storage.size; },
            key: (index: number) => [...storage.keys()][index] ?? null,
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
            removeItem: (key: string) => storage.delete(key)
        }
    };
    for (const [key, value] of Object.entries(env)) Object.defineProperty(globalThis, key, { configurable: true, value });
    const approve = mock(async () => {});
    async function enable(device: NotificationPeer, key: string) {
        await observeSender(device, { key }, current);
        await enableNotifications(device, approve);
    }
    return { root, scopes, storage, serviceWorker, activation, permission, showNotification, subscribe, approve, enable };
}

test('wake hints require the active sender worker, a recent local timestamp and a surviving opt-in', async () => {
    const { enable, scopes } = setup();
    await enable(peer, await publicKey());
    await enable(other, await publicKey());
    const source = [...scopes.values()][0].active;
    const data = { kind: 'keewebx-connect-wake-v1', at: Date.now() };
    const event = { data, ports: [], origin: 'https://example.test', isTrusted: true, source } as unknown as MessageEvent;
    expect(await notificationWake(event, other)).toBeUndefined();
    for (const change of [{ source: {} }, { isTrusted: false }, { origin: 'https://other.example.test' },
        { data: { ...data, account: 'unexpected' } }, { data: { ...data, at: data.at - 16_000 } },
        { data: { ...data, at: data.at + 60_000 } }, { ports: [{}] }]) {
        expect(await notificationWake({ ...event, ...change } as MessageEvent, peer)).toBeUndefined();
    }
    const valid = await notificationWake(event, peer);
    expect(valid?.()).toBe(true);
    await disableNotifications(peer);
    expect(valid?.()).toBe(false);
    expect(await notificationWake(event, peer)).toBeUndefined();
});

test('sender discovery cannot turn on notifications, substitute an identity key or bypass the user gesture', async () => {
    const { activation, permission, approve, serviceWorker } = setup();
    const key = await publicKey();
    expect(canNotify()).toBe(true);
    await observeSender(peer, { key }, () => false);
    await observeSender({ ...peer, ownerKey: key }, { key }, current);
    await observeSender({ ...peer, clientKey: key }, { key }, current);
    expect(senderHint(peer)).toBeUndefined();
    await expect(observeSender(peer, { key: 'bad key' }, current)).rejects.toThrow();
    await observeSender(peer, { key, enabled: true }, current);
    expect(senderHint(peer)?.enabled).toBeUndefined();
    activation.isActive = false;
    await expect(enableNotifications(peer, approve)).rejects.toThrow('Permission required');
    expect(permission.requestPermission).not.toHaveBeenCalled();
    activation.isActive = true;
    permission.permission = 'denied';
    await expect(enableNotifications(peer, approve)).rejects.toThrow('Permission required');
    expect(approve).not.toHaveBeenCalled();
    expect(serviceWorker.register).not.toHaveBeenCalled();
});

test('a separate narrow worker per admission keeps the app registration and other senders intact', async () => {
    const { enable, scopes, storage, subscribe, root, showNotification, approve } = setup();
    const [a, b] = await Promise.all([publicKey(), publicKey()]);
    await enable(peer, a);
    await enable(other, b);
    expect(approve).toHaveBeenCalledTimes(6);
    expect(scopes.size).toBe(2);
    for (const scope of scopes.keys()) expect(scope).toMatch(/^https:\/\/example\.test\/app\/connect-port\/wake\/[a-f0-9]{64}\/$/);
    expect(subscribe.mock.calls.every(([options]) => options.userVisibleOnly)).toBe(true);
    expect([...storage.values()].join('')).not.toContain('https://push.example.test');
    expect(await activeSubscription(peer, b)).toBeUndefined();
    expect(await activeSubscription(peer, a)).toBeDefined();
    await testNotification(peer);
    expect(showNotification).toHaveBeenCalledWith('KeeWebX', {
        body: 'Notifications are enabled on this device.', tag: 'kwx-test'
    });
    await disableNotifications(peer);
    await disableNotifications(peer);
    expect(senderHint(peer)?.enabled).toBe(false);
    expect(await activeSubscription(peer, a)).toBeUndefined();
    expect(await activeSubscription(other, b)).toBeDefined();
    expect(scopes.size).toBe(1);
    expect(root.unregister).not.toHaveBeenCalled();
});

test('expired and rotated keys never release the previous endpoint', async () => {
    const { enable, approve, scopes, subscribe } = setup();
    const [a, b] = await Promise.all([publicKey(), publicKey()]);
    await enable(peer, a);
    const subscription = await [...scopes.values()][0].pushManager.getSubscription();
    subscription!.expirationTime = Date.now() - 1;
    expect(await activeSubscription(peer, a)).toBeUndefined();
    await expect(testNotification(peer)).rejects.toThrow('Not subscribed');
    await enableNotifications(peer, approve);
    expect(subscribe).toHaveBeenCalledTimes(2);
    await observeSender(peer, { key: a, name: 'Firefox', type: 'userscript' }, current);
    expect(await activeSubscription(peer, a)).toBeDefined();
    await observeSender(peer, { key: b, enabled: true }, current);
    expect(scopes.size).toBe(0);
    expect(await activeSubscription(peer, a)).toBeUndefined();
    expect(await activeSubscription(peer, b)).toBeUndefined();
    expect(senderHint(peer)?.key).toBe(b);
    expect(senderHint(peer)?.enabled).toBeUndefined();
});

test('pruning compares the full network, owner, client and admission, preserving other networks', async () => {
    const { scopes, enable, root } = setup();
    const changed = [{ ...peer, ownerKey: 'former' }, { ...peer, clientKey: 'removed' }, other];
    const outside = { ...peer, networkId: 'another' };
    const key = await publicKey();
    for (const row of [peer, outside, ...changed]) await enable(row, key);
    await pruneNotificationPeers('mesh', [peer, { ...other, networkId: 'another' }]);
    expect(scopes.size).toBe(2);
    for (const row of changed) expect(senderHint(row)).toBeUndefined();
    expect(await activeSubscription(peer, key)).toBeDefined();
    expect(await activeSubscription(outside, key)).toBeDefined();
    await pruneNotificationPeers('mesh', []);
    expect(scopes.size).toBe(1);
    expect(senderHint(peer)).toBeUndefined();
    expect(await activeSubscription(outside, key)).toBeDefined();
    expect(root.unregister).not.toHaveBeenCalled();
});

test('an opt-out during admission verification cancels enable before browser registration', async () => {
    const { scopes, serviceWorker } = setup();
    await observeSender(peer, { key: await publicKey() }, current);
    await expect(enableNotifications(peer, () => disableNotifications(peer))).rejects.toThrow('Sender changed');
    expect(scopes.size).toBe(0);
    expect(serviceWorker.register).not.toHaveBeenCalled();
    expect(senderHint(peer)?.enabled).toBe(false);
});

test('revocation during subscribe removes even a newly created registration after the hint is forgotten', async () => {
    const { scopes, root, subscribe } = setup();
    let revoked: Promise<void> | undefined;
    const key = await publicKey();
    await observeSender(peer, { key }, current);
    subscribe.mockImplementationOnce(() => { revoked = disableNotifications(peer, true); });
    await expect(enableNotifications(peer, async () => {})).rejects.toThrow('Sender changed');
    await revoked;
    expect(scopes.size).toBe(0);
    expect(root.unregister).not.toHaveBeenCalled();
    expect(senderHint(peer)).toBeUndefined();
    expect(await activeSubscription(peer, key)).toBeUndefined();
});

test('permission loss while reading the subscription suppresses delivery and local test', async () => {
    const { scopes, enable, permission, showNotification } = setup();
    const key = await publicKey();
    await enable(peer, key);
    const manager = [...scopes.values()][0].pushManager;
    const subscription = await manager.getSubscription();
    manager.getSubscription.mockImplementationOnce(async () => {
        permission.permission = 'denied';
        return subscription;
    });
    expect(await activeSubscription(peer, key)).toBeUndefined();
    await expect(testNotification(peer)).rejects.toThrow();
    expect(showNotification).not.toHaveBeenCalled();
});

test('a failed final grant check tears down exactly the pending worker', async () => {
    const { root, scopes, enable, subscribe } = setup();
    const key = await publicKey();
    await enable(other, key);
    await observeSender(peer, { key }, current);
    let checks = 0;
    await expect(enableNotifications(peer, async () => {
        if (++checks === 3) throw Error('Grant expired');
    })).rejects.toThrow('Grant expired');
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(scopes.size).toBe(1);
    expect(await activeSubscription(peer, key)).toBeUndefined();
    expect(await activeSubscription(other, key)).toBeDefined();
    expect(root.unregister).not.toHaveBeenCalled();
});

test('disabled storage and malformed hints cannot restore a grant or prevent worker cleanup', async () => {
    const { storage, enable, scopes } = setup();
    const key = await publicKey();
    await enable(peer, key);
    const id = [...storage.keys()][0];
    storage.set(id, JSON.stringify({ key, enabled: true, name: 'Owner\u202E' }));
    expect(senderHint(peer)).toBeUndefined();
    expect(await activeSubscription(peer, key)).toBeUndefined();
    localStorage.removeItem = () => { throw Error('Storage blocked'); };
    await expect(disableNotifications(peer, true)).rejects.toThrow('Storage blocked');
    expect(scopes.size).toBe(0);
});
