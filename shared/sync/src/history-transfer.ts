import { hash, isDigest, nonce } from '@keewebx/crypto';
import type { Guard } from '@keewebx/mesh';
import type { Session } from '@keewebx/p2p/session';
import { maxBytes } from '@keewebx/p2p/transport';

/** Bound to one vault and one peer. The host owns the manifest format and
 * sharing policy. Only provide heads explicitly listed in the current offer.
 * Authorization can run more than once, including just before dispatch. */
export interface HistoryPort {
    offer(): Promise<{ manifest: ArrayBuffer; authorize(): Promise<void> } | undefined>;
    missing(manifest: ArrayBuffer): Promise<string[]>;
    provide(head: string): Promise<{ bytes: ArrayBuffer; authorize(): Promise<void> } | undefined>;
    accept(head: string, bytes: ArrayBuffer): Promise<void>;
}

const maxManifest = 65536;
const maxHeads = 50;
const maxTransfer = 64 * 1024 * 1024;

export function isHistoryMessage(op: string) {
    return op === 'history-offer' || op === 'history-request' || op === 'history-entry';
}

interface Batch {
    id: string;
    cancel: AbortController;
}

interface Upload extends Batch {
    busy: boolean;
    sent?: Promise<void>;
    served: Set<string>;
}

interface Download extends Batch {
    missing: string[];
    expected?: string;
}

function fits(bytes: ArrayBuffer | undefined, limit: number): bytes is ArrayBuffer {
    return bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= limit;
}

/** One optional transfer per confirmed round. Each direction has its own
 * budget and at most one outstanding snapshot. No vault receipts depend on it. */
export function historyTransfer(port: HistoryPort, guard: Guard, send: Session['send']) {
    let upload: Upload | undefined, download: Download | undefined;
    let closed = false;
    let sendBudget = maxTransfer, receiveBudget = maxTransfer;
    let requests = maxHeads, responses = maxHeads;

    // A thrown dispatch hook would invalidate the session's ordered send
    // queue. Cancel this batch instead, including a stalled authorization
    // when a new vault round needs the channel.
    async function dispatch(batch: Batch, fields: string[], bytes?: ArrayBuffer, authorize?: () => Promise<void>) {
        const { signal } = batch.cancel;
        if (signal.aborted) return;
        guard('send');
        await send(fields, bytes, async () => {
            if (signal.aborted) return;
            let release: (() => void) | undefined;
            try {
                guard('send');
                if (authorize) {
                    const cancelled = new Promise<void>(resolve => {
                        release = () => resolve();
                        signal.addEventListener('abort', release, { once: true });
                    });
                    await Promise.race([cancelled, authorize()]);
                    guard('send');
                }
            } catch {
                batch.cancel.abort();
            } finally {
                if (release) signal.removeEventListener('abort', release);
            }
        }, signal);
    }

    async function announce(batch: Upload) {
        guard('send');
        const offer = await port.offer();
        if (!offer || batch.cancel.signal.aborted || !fits(offer.manifest, maxManifest)) return;
        batch.id = nonce();
        batch.busy = false;
        batch.sent = dispatch(batch, ['history-offer', batch.id], offer.manifest, () => offer.authorize());
        await batch.sent;
    }

    async function provide(batch: Upload, head: string) {
        // A fast peer can reply before the transport finishes resolving
        // send(). Reserve one request, but never read two files in parallel.
        batch.busy = true;
        await batch.sent;
        if (batch.cancel.signal.aborted) return;
        guard('receive');
        guard('send');
        batch.served.add(head);
        responses--;
        const item = await port.provide(head);
        if (!item || batch.cancel.signal.aborted || !fits(item.bytes, Math.min(maxBytes, sendBudget)) ||
            await hash(item.bytes) !== head || batch.cancel.signal.aborted) return;
        sendBudget -= item.bytes.byteLength;
        batch.busy = false;
        batch.sent = dispatch(batch, ['history-entry', batch.id, head], item.bytes, () => item.authorize());
        await batch.sent;
    }

    async function request(batch: Download) {
        if (batch.cancel.signal.aborted || !requests || !receiveBudget) return;
        const head = batch.missing.shift();
        if (!head) return;
        requests--;
        batch.expected = head;
        await dispatch(batch, ['history-request', batch.id, head]);
    }

    async function inspect(batch: Download, manifest: ArrayBuffer) {
        guard('receive');
        const missing = await port.missing(manifest);
        if (batch.cancel.signal.aborted) return;
        batch.missing = [...new Set(missing.slice(0, requests).filter(isDigest))];
        await request(batch);
    }

    async function accept(batch: Download, head: string, bytes: ArrayBuffer) {
        guard('receive');
        delete batch.expected;
        receiveBudget -= bytes.byteLength;
        if (await hash(bytes) !== head || batch.cancel.signal.aborted) return;
        guard('apply');
        await port.accept(head, bytes);
        await request(batch);
    }

    return {
        offer() {
            upload?.cancel.abort();
            if (closed || !sendBudget || !responses) return;
            const batch: Upload = { id: '', cancel: new AbortController(), busy: true, served: new Set() };
            upload = batch;
            void announce(batch).catch(() => batch.cancel.abort());
        },
        receive(fields: string[], bytes?: ArrayBuffer) {
            const [op, id, head] = fields;
            if (closed || !isDigest(id)) return;
            if (op === 'history-offer' && fields.length === 2 && download?.id !== id && requests &&
                receiveBudget && fits(bytes, maxManifest)) {
                download?.cancel.abort();
                const batch: Download = { id, cancel: new AbortController(), missing: [] };
                download = batch;
                void inspect(batch, bytes).catch(() => batch.cancel.abort());
            } else if (fields.length === 3 && isDigest(head)) {
                if (op === 'history-request' && !bytes && upload?.id === id && !upload.cancel.signal.aborted &&
                    !upload.busy && responses && sendBudget && !upload.served.has(head)) {
                    const batch = upload;
                    void provide(batch, head).catch(() => batch.cancel.abort());
                } else if (op === 'history-entry' && download?.id === id && !download.cancel.signal.aborted &&
                    download.expected === head && fits(bytes, Math.min(maxBytes, receiveBudget))) {
                    const batch = download;
                    void accept(batch, head, bytes).catch(() => batch.cancel.abort());
                }
            }
        },
        cancel() {
            closed = true;
            upload?.cancel.abort();
            download?.cancel.abort();
        }
    };
}
