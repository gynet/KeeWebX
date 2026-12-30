import { Worker, parentPort, workerData, type MessagePort, MessageChannel } from 'node:worker_threads';
import type { ChannelEvents, PairTransport, DiscoveryMode, Route } from '../../shared/p2p/src/transport';
import { startLoopbackStun } from '../core/loopback-stun';

interface Run {
    role: 'connect-loopback';
    bus: string;
    route: Route;
    mode?: DiscoveryMode;
}

// One Bun isolate per endpoint keeps Trystero's room and peer caches separate.
// The local relay handles only live Nostr subscriptions and announcements.
// Only the worker's WebSocket is replaced. The actual data channel uses native WebRTC.
function installDiscovery(bus: string, relay: string) {
    class LocalSocket extends EventTarget {
        private readonly channel = new BroadcastChannel(bus);
        private readonly filters = new Map<string, { kinds: number[]; '#x': string[] }>();
        readyState = 0;
        onopen?: () => void;
        onclose?: () => void;
        onmessage?: (event: MessageEvent) => void;

        constructor(readonly url: string) {
            super();
            if (url !== relay) throw Error('Nonlocal discovery');
            this.channel.onmessage = ({ data: item }) => {
                for (const [id, query] of this.filters) {
                    if (query.kinds.includes(item.kind) && query['#x'].includes(item.tags[0][1])) {
                        this.reply(['EVENT', id, item]);
                    }
                }
            };
            queueMicrotask(() => {
                if (!this.readyState) { this.readyState = 1; this.onopen?.(); }
            });
        }

        private reply(message: unknown[]) {
            const event = new MessageEvent('message', { data: JSON.stringify(message) });
            this.onmessage?.(event);
            this.dispatchEvent(event);
        }

        send(raw: string) {
            const [type, item, query] = JSON.parse(raw);
            if (type === 'REQ') {
                this.filters.set(item, query);
                this.reply(['EOSE', item]);
            } else if (type === 'CLOSE') this.filters.delete(item);
            else if (type === 'EVENT') {
                this.channel.postMessage(item);
                this.reply(['OK', item.id, true, '']);
            }
        }

        close() {
            this.readyState = 3;
            this.channel.close();
            this.onclose?.();
        }
    }
    Object.defineProperty(globalThis, 'WebSocket', { value: LocalSocket });
}

async function run(port: MessagePort, { bus, route, mode }: Run) {
    installDiscovery(bus, route.relays[0]);
    const { headlessTransport } = await import('../../shared/p2p/src/browser/headless');
    const channel = headlessTransport.open(route, {
        async connected(local, remote) { port.postMessage({ type: 'connected', local, remote }); },
        async message(frame, bytes) { port.postMessage({ type: 'message', frame, bytes }); },
        closed(error) { port.postMessage({ type: 'closed', failed: error !== undefined }); }
    }, mode);
    port.on('message', async ({ frame, payload, receipt, guarded }) => {
        if (!receipt) {
            await channel.close();
            port.postMessage({ type: 'disposed' });
            return;
        }
        const check = () => new Promise<void>((resolve, reject) => {
            receipt.once('message', (allowed: boolean) => allowed ? resolve() : reject(Error('Denied')));
            receipt.postMessage('check');
        });
        try {
            await channel.send(frame, payload, guarded ? check : undefined);
            receipt.postMessage('sent');
        } catch { receipt.postMessage('failed'); }
        finally { receipt.close(); }
    });
}

if (parentPort && workerData?.role === 'connect-loopback') await run(parentPort, workerData);

export async function loopback() {
    const stun = await startLoopbackStun();
    const relay = 'wss://127.0.0.1/';
    const network = { relays: [relay], stun: [stun.url] };
    const bus = crypto.randomUUID();
    const workers = new Set<Worker>();
    const transport: PairTransport = {
        open(route, events: ChannelEvents, mode) {
            const { room, secret } = route;
            if (route.turn || route.relayRoute || route.requestRelay || route.relays.length !== 1 ||
                route.relays[0] !== relay || route.stun.length !== 1 || route.stun[0] !== stun.url) {
                throw Error('Expected the local Connect test network');
            }
            const data: Run = {
                role: 'connect-loopback', route: { room, secret, relays: [relay], stun: [stun.url] }, bus, mode
            };
            const worker = new Worker(import.meta.path, { workerData: data });
            workers.add(worker);
            const pending = new Set<() => void>();
            let closed = false;
            let queue = Promise.resolve();
            const close = async (error?: Error) => {
                if (closed) return;
                closed = true;
                for (const cancel of pending) cancel();
                worker.postMessage({ type: 'close' });
                events.closed(error);
            };
            worker.on('error', () => void close(Error('Native WebRTC worker failed')));
            worker.on('message', ({ type, local, remote, frame, bytes, failed }) => {
                if (type === 'disposed') {
                    workers.delete(worker);
                    void worker.terminate();
                    return;
                }
                queue = queue.then(async () => {
                    if (closed) return;
                    if (type === 'connected') await events.connected(local, remote);
                    else if (type === 'message') await events.message(frame, bytes);
                    else await close(failed ? Error('Native WebRTC channel failed') : undefined);
                }).catch(close);
            });
            return {
                send(frame, payload, beforeDispatch) {
                    if (closed) throw Error('Closed');
                    return new Promise<void>((resolve, reject) => {
                        const { port1, port2 } = new MessageChannel();
                        const finish = (sent = false) => {
                            port1.close();
                            pending.delete(cancel);
                            if (sent) resolve();
                            else reject(Error('Native WebRTC send failed'));
                        };
                        const cancel = () => finish();
                        pending.add(cancel);
                        port1.on('message', async result => {
                            if (result !== 'check') return finish(result === 'sent');
                            try { await beforeDispatch?.(); port1.postMessage(!closed); }
                            catch { port1.postMessage(false); }
                        });
                        worker.postMessage({ frame, payload, guarded: !!beforeDispatch, receipt: port2 }, [port2]);
                    });
                },
                close
            };
        }
    };
    return {
        transport, network, bus,
        async close() {
            stun.close();
            await Promise.all([...workers].map(worker => worker.terminate()));
        }
    };
}
