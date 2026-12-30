import { nonce } from '@keewebx/crypto';
import type { ChannelEvents, PairTransport } from '@keewebx/p2p/transport';
import { protocol } from '../src/mesh/protocol';

// Only the ordered channel is simulated. Use the actual issuer check, session
// proofs, comparison codes, join exchange, receipts and derived routes.
export function wire() {
    type Port = { events: ChannelEvents; room: string; closed: boolean; queue: Promise<void> };
    const endpoints: Port[] = [];
    const sent: string[] = [];
    let onSend: (operation: string) => void = () => {};
    function enqueue(port: Port, task: () => Promise<void> | void) {
        port.queue = port.queue.then(() => { if (!port.closed) return task(); })
            .catch(error => port.events.closed(error));
    }
    const transport: PairTransport = {
        open(address, events) {
            const local: Port = { events, room: address.room, closed: false, queue: Promise.resolve() };
            const peer = () => endpoints.find(e => e !== local && e.room === address.room && !e.closed);
            endpoints.push(local);
            const other = peer();
            if (other) {
                const a = nonce(), b = nonce();
                enqueue(other, () => other.events.connected(a, b));
                enqueue(local, () => events.connected(b, a));
            }
            return {
                async send(frame, bytes, authorize) {
                    await authorize?.();
                    const receiver = peer();
                    if (!receiver || local.closed) throw Error('closed');
                    const operation = frame[0] !== 'data' ? frame[0] : frame[3] === protocol ? frame[4] : frame[3];
                    sent.push(operation);
                    onSend(operation);
                    // The sender may clear its byte buffer as soon as send resolves.
                    const packet = frame.slice(), body = bytes?.slice();
                    enqueue(receiver, () => receiver.events.message(packet, body));
                },
                async close() {
                    local.closed = true;
                    const receiver = peer();
                    if (receiver) enqueue(receiver, () => receiver.events.closed());
                }
            };
        }
    };
    return { transport, sent, endpoints, intercept(fn: typeof onSend) { onSend = fn; } };
}
