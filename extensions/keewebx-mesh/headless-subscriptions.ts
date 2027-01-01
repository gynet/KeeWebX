import { encode, hash, isDigest } from '@keewebx/crypto';
import { activeSubscription, observeSender, senderHint } from 'app/extension-host/notifications';
import type { Device } from './store';

export function headlessPeer(device: Device) {
    const { key, admission, networkId, ownerKey } = device;
    if (device.kind !== 'headless' || !device.roster || !admission || !networkId || !ownerKey) return;
    return { networkId, ownerKey, admission, clientKey: key };
}

async function binding(device: Device) {
    const peer = headlessPeer(device);
    if (!peer) return;
    const hint = senderHint(peer);
    if (!hint || hint.enabled === undefined) return;
    const { key: vapidPublicKey } = hint;
    const endpoint = (await activeSubscription(peer, vapidPublicKey))?.endpoint ?? null;
    const receipt = await hash(encode('kwx/push-subscription/1', vapidPublicKey, endpoint).buffer);
    return { receipt, pushSubscription: { vapidPublicKey, endpoint } };
}

const confirmed = new Map<string, string>();

export const headlessSubscriptions = {
    async receive(device: Device, packet: { pushKey?: unknown; pushReceipt?: unknown }, current: () => boolean) {
        const peer = headlessPeer(device);
        if (!peer || !current()) return false;
        const before = senderHint(peer);
        if (typeof packet.pushKey === 'string' && before?.key !== packet.pushKey) {
            await observeSender(peer, { key: packet.pushKey }, current);
            confirmed.delete(peer.admission);
            return current();
        }
        if (isDigest(packet.pushReceipt)) {
            const active = await binding(device);
            if (active?.receipt === packet.pushReceipt && current() && confirmed.get(peer.admission) !== active.receipt) {
                confirmed.set(peer.admission, active.receipt);
                return true;
            }
        }
        return false;
    },
    async send(device: Device) {
        const active = await binding(device);
        if (active && confirmed.get(device.admission!) !== active.receipt) {
            return { pushSubscription: active.pushSubscription };
        }
    }
};
