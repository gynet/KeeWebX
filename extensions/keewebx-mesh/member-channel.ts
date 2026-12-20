import { check, isDigest } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { catalogTransferTimeoutMs, type OfflineSend } from '@keewebx/sync/catalog';
import { decodeOffline, verifyMemberTip, type MemberEdit, type MemberTip } from '@keewebx/sync/offline';

type Entry = MemberEdit & { id: string };
type Reply = { kind: string; bytes?: ArrayBuffer };
type Complete = (reply?: Reply) => void;

function validEdit(edit: MemberEdit) {
    return isDigest(edit.base) && isDigest(edit.head) && edit.base !== edit.head &&
        typeof edit.signature === 'string' && /^[0-9a-f]{128}$/.test(edit.signature);
}

function readList(bytes?: ArrayBuffer): Entry[] {
    const list = decodeOffline(bytes);
    check(Array.isArray(list) && list.length <= 64, 'invalid member list');
    const seen = new Set<string>();
    for (const entry of list) {
        check(entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length === 4 &&
            isDigest(entry.id) && validEdit(entry) && !seen.has(entry.id), 'invalid member edit');
        seen.add(entry.id);
    }
    return list;
}

function validPayload(bytes?: ArrayBuffer): bytes is ArrayBuffer {
    return bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxBytes;
}

function replyFor(kind: string, ids: number) {
    switch (kind) {
        case 'member-stored':
        case 'member-failed': return 'member-put';
        case 'member-list': return 'member-poll';
        case 'member-data': return 'member-get';
        case 'member-tip': return 'member-tip';
        case 'member-copy': return 'member-read';
        // Missing tips carry the recipient ID, reads add a head and owner
        // downloads also include the source ID.
        case 'member-gone': return ids === 1 ? 'member-tip' : ids === 2 ? 'member-read' : 'member-get';
    }
}

/** One optional protocol per Headless catalog. The caller verifies the signed
 * edits, content and live grants independently of these transport receipts. */
export class MemberChannel {
    private readonly lifetime = new AbortController();
    private readonly pending = new Map<string, Complete>();
    private started = false;
    private supported = false;

    constructor(private readonly send: OfflineSend, private readonly active: () => boolean,
        private readonly notify: () => void) {}

    get ready() { return this.supported && this.active(); }

    start() {
        if (this.started || this.lifetime.signal.aborted || !this.active()) return;
        this.started = true;
        // Older nodes ignore this frame. Never retry or block ordinary backups.
        try { void this.send(['member-hello'], undefined, this.lifetime.signal).catch(() => this.close()); }
        catch { this.close(); }
    }

    receive(fields: string[], bytes?: ArrayBuffer) {
        if (!this.started || this.lifetime.signal.aborted) return;
        if (!this.active()) return this.close();
        const [kind, ...ids] = fields;
        if (kind === 'member-ready' && !ids.length && bytes === undefined && !this.supported) {
            this.supported = true;
            this.notify();
            return;
        }
        if (!this.supported || !ids.every(isDigest)) return;
        const operation = replyFor(kind, ids.length);
        if (operation) this.pending.get([operation, ...ids].join(':'))?.({ kind, bytes });
    }

    async tip(id: string, signal: AbortSignal): Promise<MemberTip | undefined> {
        check(isDigest(id), 'invalid member offer');
        const reply = await this.request(['member-tip', id], signal);
        if (reply.kind === 'member-gone') {
            check(reply.bytes === undefined, 'invalid member tip');
            return;
        }
        const tip = await verifyMemberTip(decodeOffline(reply.bytes));
        check(this.ready && !signal.aborted && tip.grant.id === id, 'invalid member tip');
        return tip;
    }

    async read(id: string, head: string, signal: AbortSignal): Promise<ArrayBuffer> {
        check([id, head].every(isDigest), 'invalid member copy');
        const reply = await this.request(['member-read', id, head], signal);
        check(reply.kind === 'member-copy' && validPayload(reply.bytes), 'member copy unavailable');
        return reply.bytes;
    }

    async put(id: string, edit: MemberEdit, bytes: ArrayBuffer, signal: AbortSignal): Promise<void> {
        check(isDigest(id) && validEdit(edit) && validPayload(bytes), 'invalid member upload');
        const { base, head, signature } = edit;
        const reply = await this.request(['member-put', id, base, head, signature], signal, bytes);
        check(reply.kind === 'member-stored' && reply.bytes === undefined, 'member edit not stored');
    }

    async poll(sourceId: string, signal: AbortSignal): Promise<Entry[]> {
        check(isDigest(sourceId), 'invalid member source');
        const reply = await this.request(['member-poll', sourceId], signal);
        return readList(reply.bytes);
    }

    async get(sourceId: string, id: string, head: string, signal: AbortSignal): Promise<ArrayBuffer> {
        check([sourceId, id, head].every(isDigest), 'invalid member download');
        const reply = await this.request(['member-get', sourceId, id, head], signal);
        check(reply.kind === 'member-data' && validPayload(reply.bytes), 'member edit unavailable');
        return reply.bytes;
    }

    async ack(sourceId: string, id: string, head: string, signal: AbortSignal, ownerHead?: string): Promise<void> {
        const receipt = [sourceId, id, head];
        if (ownerHead !== undefined) receipt.push(ownerHead);
        check(receipt.every(isDigest), 'invalid member receipt');
        await this.request(['member-ack', ...receipt], signal);
    }

    private request(fields: string[], signal: AbortSignal, bytes?: ArrayBuffer): Promise<Reply> {
        const [operation, id, , head] = fields;
        const token = (operation === 'member-put' ? [operation, id, head] : fields).join(':');
        // Replies carry the operation and digest tuple, not a request number.
        // Two concurrent requests with the same tuple would be indistinguishable.
        check(this.ready && !signal.aborted && !this.pending.has(token), 'member channel unavailable');
        const sending = new AbortController();
        const deadline = Date.now() + catalogTransferTimeoutMs;
        return new Promise<Reply>((resolve, reject) => {
            const cancel = () => complete();
            const complete: Complete = reply => {
                if (this.pending.get(token) !== complete) return;
                this.pending.delete(token);
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
                // A suspended browser may deliver a reply before its overdue timer.
                if (reply && this.ready && !signal.aborted && Date.now() < deadline) resolve(reply);
                else {
                    sending.abort();
                    reject(Error('member request interrupted'));
                }
            };
            const timer = setTimeout(cancel, catalogTransferTimeoutMs);
            this.pending.set(token, complete);
            signal.addEventListener('abort', cancel, { once: true });
            try {
                void this.send(fields, bytes, sending.signal).then(() => {
                    // No remote response is defined for a receipt.
                    if (operation === 'member-ack') complete({ kind: operation });
                }, cancel);
            } catch { cancel(); }
        });
    }

    close() {
        if (this.lifetime.signal.aborted) return;
        const notify = this.supported;
        this.supported = false;
        this.lifetime.abort();
        for (const complete of this.pending.values()) complete();
        if (notify) this.notify();
    }
}
