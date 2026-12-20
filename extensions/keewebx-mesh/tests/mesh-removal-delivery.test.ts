import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import type { connect, Session } from '@keewebx/p2p/session';
import type { Device, Removal } from '../store';

const phone: Device = { key: nonce(), name: 'Phone', secret: nonce() };
const node: Device = { key: nonce(), name: 'Node', secret: nonce(), kind: 'headless' };
const queue = new Map<string, Removal>();
const sent: string[][] = [];
const rooms = new Map<string, Parameters<typeof connect>[5]>();
let beforeWrite: (() => void) | undefined;
const windowProperty = Object.getOwnPropertyDescriptor(globalThis, 'window');
Object.assign(globalThis, { window: globalThis });

function enqueue(key: string, scope = nonce(), address?: string) {
    const notice = { key, token: nonce(), scope, expires: Date.now() + 60000, address };
    queue.set(key, notice);
    return notice;
}

const current = (removal: Removal) => queue.get(removal.key)?.token === removal.token;
mock.module('../store', () => ({
    pendingRemovals: async () => [...queue.values()],
    clearRemoval: async (notice: Removal) => { if (current(notice)) queue.delete(notice.key); },
    isCurrentRemoval: async (notice: Removal) => current(notice),
    devices: async () => [phone, node],
    deviceIdentity: async () => ({ publicKey: nonce() }),
    inbox: async (device: Device) => device.key,
    hasGrant: mock(), withdraw: mock()
}));
mock.module('@keewebx/p2p/pairing', () => ({ route: async (address: string) => ({ room: address }) }));
mock.module('@keewebx/p2p/session', () => ({
    connect(...args: Parameters<typeof connect>): Session {
        const [, route, , , , events] = args;
        rooms.set(route.room, events);
        return {
            async send(fields, _bytes, authorize) {
                // Session checks after signing. The transport checks again when
                // its route is ready, just before dispatching the frame.
                await authorize?.();
                beforeWrite?.();
                await authorize?.();
                sent.push(fields);
            },
            async close() { rooms.delete(route.room); }
        };
    }
}));
const { RemovalDelivery } = await import('../removals');
const delivery = new RemovalDelivery();
async function scan(probe?: Parameters<typeof delivery.tick>[4]) {
    delivery.tick({ open: mock() }, { relays: [], stun: [] }, () => true, () => false, probe, mock());
    await new Promise<void>(resolve => setImmediate(resolve));
}
afterEach(() => {
    delivery.reset();
    rooms.clear();
    queue.clear();
    sent.length = 0;
    beforeWrite = undefined;
});

test('re-enrollment while negotiating cancels the old removal before dispatch', async () => {
    enqueue(phone.key);
    await scan();
    queue.delete(phone.key);
    await expect(rooms.get(phone.key)!.ready(phone.key, '')).rejects.toThrow('superseded removal');
    expect(sent).toHaveLength(0);
});

test('a replacement token wins even after signing, without clearing the new withdrawal', async () => {
    const notice = enqueue(phone.key);
    await scan();
    beforeWrite = () => { enqueue(phone.key, notice.scope); };
    await expect(rooms.get(phone.key)!.ready(phone.key, '')).rejects.toThrow('superseded removal');
    expect(sent).toHaveLength(0);
    expect(queue.get(phone.key)?.token).not.toBe(notice.token);
});

test('Headless skips scoped withdrawals and grant probes while Web still waits for an ACK', async () => {
    const skipped = enqueue(node.key);
    const notice = enqueue(phone.key);
    await scan({ key: node.key, scope: skipped.scope, current: () => true });
    expect([...rooms.keys()]).toEqual([phone.key]);
    expect(queue.has(node.key)).toBe(false);
    const room = rooms.get(phone.key)!;
    await room.ready(phone.key, '');
    expect(sent).toEqual([['remove', notice.token, notice.scope]]);
    expect(queue.has(phone.key)).toBe(true);
    await room.message(['ack', notice.token]);
    expect(queue.size).toBe(0);
});

test('network departures still check the latest token and use the saved return address', async () => {
    const former = nonce(), address = nonce();
    const notice = enqueue(former, '', address);
    await scan();
    const room = rooms.get(address)!;
    await room.ready(former, '');
    expect(sent).toEqual([['remove', notice.token, '']]);
    await room.message(['ack', notice.token]);
    expect(queue.size).toBe(0);
    delivery.reset();
    enqueue(former, '', address);
    await scan();
    queue.delete(former);
    await expect(rooms.get(address)!.ready(former, '')).rejects.toThrow('superseded removal');
    expect(sent).toHaveLength(1);
});

afterAll(() => {
    if (windowProperty) Object.defineProperty(globalThis, 'window', windowProperty);
    else Reflect.deleteProperty(globalThis, 'window');
});
