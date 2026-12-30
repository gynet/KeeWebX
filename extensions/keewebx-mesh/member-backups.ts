import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { check, isDigest } from '@keewebx/crypto';
import { openedLocalHash } from 'hooks/local-save';
import { signMemberEdit, verifyMemberEdit, type MemberTip } from '@keewebx/sync/offline';
import { openMemberSync } from './member-sync';
import { mergeMemberBackup } from './owner-merge';
import { offlinePermissions, state } from './store';
import type { MemberLink, MemberReceipt, OfflineOffer, OfflineVaults } from './offline-vaults';

interface Work {
    link: MemberLink;
    id: string;
    signature?: string;
    edits?: string;
    stamp: number;
    database: FileModel['db'];
    next: number;
    failures: number;
    aligned?: string;
    review?: boolean;
    controller?: AbortController;
    tip?: 'reading' | 'interrupted';
}

interface Task {
    file: FileModel;
    work: Work;
    current(): void;
    signal: AbortSignal;
}

type Result = 'applied' | 'review' | 'deferred';
const idle = 15_000;

// Use the existing runtime tick and catalog connection. Serialize installations
// across every node backing up the same local file.
export class MemberBackups {
    private readonly jobs = new Map<FileModel, Map<string, Work>>();

    constructor(private readonly model: AppModel, private readonly vaults: OfflineVaults,
        private readonly notify: () => void,
        private readonly changed: (file: FileModel, peer: string, review: boolean) => void) {}

    private discard(work: Work) {
        work.controller?.abort();
        work.link.receipts.delete(work.id);
    }

    detach(file: FileModel) {
        for (const work of this.jobs.get(file)?.values() ?? []) this.discard(work);
        this.jobs.delete(file);
    }

    // A window switch interrupts an active transfer, not a saved receipt.
    pause() {
        for (const [file, jobs] of this.jobs) {
            for (const [key, work] of jobs) if (work.controller) {
                // A tip reply carries only the offer ID, not a request number.
                // Drain this read before reusing its slot, but never apply its
                // result after a pause. A full reset still aborts the request.
                if (work.tip && work.signature && work.database === file.db && work.stamp === file.editSeq &&
                    this.model.fileInfos.get(file.id)?.shareSource?.id === work.id &&
                    work.link.receipts.get(work.id)?.status === 'stored') {
                    work.tip = 'interrupted';
                    continue;
                }
                this.discard(work);
                jobs.delete(key);
            }
        }
    }

    reset() {
        for (const file of this.jobs.keys()) this.detach(file);
    }

    tick(file: FileModel, active: () => boolean) {
        const source = this.model.fileInfos.get(file.id)?.shareSource;
        const jobs = this.jobs.get(file) ?? new Map<string, Work>();
        const links = [...this.vaults.memberLinks(file.id, source?.id)];
        const live = new Set<string>();
        for (const { link, offer, source: original } of links) {
            const key = link.node.key;
            const id = offer?.grant.id ?? original;
            if (!id) continue;
            live.add(key);
            const work = jobs.get(key);
            if (work && work.link === link && work.id === id && work.signature === offer?.grant.signature &&
                work.edits === offer?.grant.edits && work.stamp === file.editSeq && work.database === file.db) continue;
            if (work) this.discard(work);
            jobs.set(key, { link, id, stamp: file.editSeq, database: file.db, signature: offer?.grant.signature,
                edits: offer?.grant.edits, next: 0, failures: 0 });
        }
        for (const [key, job] of jobs) {
            if (live.has(key)) continue;
            this.discard(job);
            jobs.delete(key);
        }
        if (!jobs.size) return this.detach(file);
        this.jobs.set(file, jobs);
        if (!active() || [...jobs.values()].some(job => job.controller)) return;
        const now = Date.now();
        for (const { link, offer } of links) {
            const work = jobs.get(link.node.key);
            if (!work || work.review || now < work.next) continue;
            const controller = work.controller = new AbortController();
            const { signal } = controller;
            const current = () => check(!signal.aborted && work.tip !== 'interrupted' && active() && link.channel.ready &&
                (!offer || this.vaults.listed(link, offer)), 'inactive member transfer');
            const task = { file, work, current, signal };
            const run = offer ? this.sync(task, offer) : this.collect(task);
            void run.then(again => {
                work.failures = 0;
                work.next = Date.now() + (again ? 1000 : idle);
            }).catch(() => {
                work.next = work.tip === 'interrupted' ? 0 :
                    Date.now() + Math.min(60_000, 4000 * 2 ** Math.min(work.failures++, 4));
            }).finally(() => {
                work.tip = undefined;
                work.controller = undefined;
            });
            break;
        }
    }

    private async authorize(task: Task, offer: OfflineOffer, tip: MemberTip) {
        const { link } = task.work;
        const { grant, owner } = offer;
        check(tip.grant.signature === grant.signature, 'stale member tip');
        const state = await offlinePermissions(link.node, false);
        task.current();
        check(state.roster?.signature === grant.roster && state.members.some(peer =>
            peer.key === owner.key && peer.secret === owner.secret && peer.kind !== 'headless'), 'stale source');
        const writer = tip.author?.recipient;
        if (writer && writer !== link.me.publicKey) {
            check(state.members.some(peer => peer.key === writer && peer.kind !== 'headless'), 'inactive author');
        }
    }

    private async sync(task: Task, offer: OfflineOffer) {
        const { file, work, signal, current } = task;
        const { id, link } = work;
        const { channel, receipts } = link;
        work.tip = 'reading';
        const tip = await channel.tip(id, signal);
        current();
        work.tip = undefined;
        if (!tip) {
            if (receipts.delete(id)) this.notify();
            work.aligned = undefined;
            return false;
        }
        const head = tip.edit?.head ?? tip.grant.head;
        if (work.aligned === head && tip.grant.signature === offer.grant.signature &&
            (head === offer.grant.head || receipts.get(id)?.head === head)) return false;
        await this.authorize(task, offer, tip);
        const vault = await openMemberSync(this.model, file, { ...offer, grant: tip.grant }, current);
        const { local, base, direct, validate } = vault;
        const receipt = (status: MemberReceipt['status'], version = local.head) => {
            receipts.set(id, { head: version, status });
            this.notify();
        };
        const confirmVersion = (version: string) => {
            validate();
            work.stamp = file.editSeq;
            work.database = file.db;
            work.aligned = version;
            if (version !== offer.grant.head) receipt('stored', version);
        };
        const checkpointLocal = async () => {
            validate();
            if (!vault.checkpointed) await vault.remember();
            confirmVersion(local.head);
        };
        if (local.head === head) {
            await checkpointLocal();
            return false;
        }
        if (head !== base.head) {
            const bytes = tip.edit ? await channel.read(id, head, signal) : await this.vaults.download(offer, signal);
            if (tip.edit && tip.author) await verifyMemberEdit(tip.author, tip.edit, bytes);
            await this.authorize(task, offer, tip);
            validate();
            const result = await vault.merge({ head, bytes, base: tip.edit?.base });
            work.review = result === 'review';
            // The node supplied this exact verified version. A locally
            // generated merge still needs a separate upload and receipt.
            if (result === 'applied' && vault.installedHead === head) confirmVersion(head);
            this.refresh(task, result, offer.owner.key);
            return result === 'applied';
        }
        // A copy just obtained from the original editor is not a new edit.
        if (local.head === direct || local.head === base.head) return false;
        if (receipts.get(id)?.status === 'stored' && receipts.get(id)?.head === local.head) return false;
        const edit = await signMemberEdit(link.me, tip.grant, base.head, local.bytes);
        validate();
        check(edit.head === local.head, 'changed member snapshot');
        receipt('sending');
        try {
            await channel.put(id, edit, local.bytes, signal);
            await this.authorize(task, offer, tip);
            validate();
        } catch (error) {
            if (!signal.aborted && this.vaults.listed(link, offer)) receipt('failed');
            throw error;
        }
        receipt('stored');
        // A receipt covers durable storage, not winning a simultaneous save.
        // Read back the actual tip before advancing the local merge ancestor.
        work.tip = 'reading';
        const published = await channel.tip(id, signal);
        current();
        work.tip = undefined;
        if (published?.grant.signature === offer.grant.signature && published.edit?.head === local.head) {
            await checkpointLocal();
            return false;
        }
        return true;
    }

    private refresh(task: Task, result: Result, peer: string) {
        if (result !== 'deferred' && !task.signal.aborted) this.changed(task.file, peer, result === 'review');
    }

    private async collect(task: Task) {
        const { file, work: { link, id: source }, current, signal } = task;
        const entries = await link.channel.poll(source, signal);
        if (!entries.length) return false;
        const [access, record] = await Promise.all([offlinePermissions(link.node, true), state(file.id)]);
        current();
        const share = access.shares.find(s => s.fileId === file.id && s.sourceId === source);
        if (!access.roster || !share) return false;
        for (const edit of entries) {
            current();
            const writer = share.recipients.find(r => r.id === edit.id);
            const peer = access.members.find(p => p.key === writer?.key && p.kind !== 'headless');
            if (!peer || record.peers.some(p => p.key === peer.key && (p.pending || p.pendingHead))) continue;
            const bytes = await link.channel.get(source, edit.id, edit.head, signal);
            current();
            const result = await mergeMemberBackup(this.model, file, access.node, peer, source, edit.id, edit, bytes, current);
            this.refresh(task, result, peer.key);
            if (result !== 'applied') continue;
            current();
            const ownerHead = await openedLocalHash(this.model, file);
            current();
            check(isDigest(ownerHead), 'missing merged version');
            await link.channel.ack(source, edit.id, edit.head, signal, ownerHead);
            // Only the first pending revision from each writer was listed.
            // Another revision by this writer may precede the next writer's
            // parent. Refresh the ordered queue after committing one entry.
            return true;
        }
        return false;
    }
}
