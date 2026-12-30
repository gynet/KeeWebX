import type { FileModel } from 'models/file-model';
import { catalogTransferTimeoutMs, type CatalogState, type Offer } from '@keewebx/sync/catalog';
import type { PeerAttempt, PeerLink } from '@keewebx/sync/peer-roster';
import { connectionLog } from './connection-log';
import type { DeferBackup, openCatalog } from './discovery';
import type { Device } from './store';

type Channel = Awaited<ReturnType<typeof openCatalog>>;
export type CatalogSession = Readonly<CatalogState & {
    request(offer: Offer): Promise<void>;
    cancel(): void;
}>;
export interface CatalogObserver {
    changed(view?: CatalogSession): void;
    received(offer: Offer, bytes: ArrayBuffer): void;
}
interface LinkHost {
    installed(link: CatalogLink): boolean;
    restart(): void;
    notify(): void;
    observer(): CatalogObserver | undefined;
}

interface Read {
    file: FileModel;
    database: FileModel['db'];
    stamp: number;
}

// One connection attempt owns its outstanding reads, queued offers and import
// deadline. Receipts that survive a disconnect belong to PeerCatalogs.
export class CatalogLink implements PeerLink {
    private readonly opened = performance.now();
    private readonly queued = new Set<string>();
    private readonly reads = new Map<string, Read>();
    private readonly deferred = new Set<string>();
    private listed = false;
    private importTimeout?: number;
    pendingConnections = false;
    awaitingUnlock?: string;
    view?: CatalogSession;
    // The roster only receives the link once openCatalog resolves. Early
    // callbacks can report discovery progress but cannot start an import.
    channel!: Channel;

    constructor(readonly device: Device, private readonly attempt: PeerAttempt, private readonly host: LinkHost) {
        const { peerSlot } = attempt;
        connectionLog.record('discovery.started', { peerSlot });
        if (device.kind === 'headless') connectionLog.record('peer.headless', { peerSlot });
    }

    elapsed() { return { peerSlot: this.attempt.peerSlot, durationMs: performance.now() - this.opened }; }

    setPending(waiting: boolean) {
        if (!this.attempt.current() || waiting === this.pendingConnections) return;
        this.pendingConnections = waiting;
        this.host.notify();
    }

    listing() { if (this.attempt.current()) this.listed = true; }

    defer(ids: Set<string>) {
        // A refresh enumerates all vaults but publishes just one.
        // Keep other outstanding offers until each is retried or withdrawn.
        if (this.attempt.current()) for (const id of ids) this.deferred.add(id);
    }

    refresh(id: string) {
        if (!this.attempt.current() || !this.channel || (!this.listed && !this.channel.canWithdraw)) return;
        if (!this.view?.ready && typeof this.channel.refresh === 'function') this.queued.add(id);
        else if (this.channel.streaming) void this.channel.refresh(id).catch(this.attempt.failed);
        else this.host.restart();
    }

    saved(id: string, edited: boolean) {
        if (this.deferred.delete(id) || (edited && this.device.kind === 'headless')) this.refresh(id);
    }

    hasRead(id: string, file: FileModel) {
        const read = this.reads.get(id);
        return read?.file === file && read.database === file.db && read.stamp === file.editSeq;
    }

    reading(id: string, file: FileModel): DeferBackup | undefined {
        if (!this.attempt.current()) return;
        this.queued.delete(id);
        this.deferred.delete(id);
        const read = { file, database: file.db, stamp: file.editSeq };
        this.reads.set(id, read);
        const { peerSlot, current, failed } = this.attempt;
        connectionLog.record('snapshot.requested', { peerSlot });
        return stage => {
            if (!this.channel || !this.host.installed(this) || this.reads.get(id) !== read) return;
            if (stage === 'request') {
                // Cancel just this read before its rejection can tear down
                // the authenticated channel and unrelated vaults.
                if (!current() || !this.channel.canWithdraw || !this.channel.streaming) return;
                void this.channel.withdraw(id).catch(failed);
            } else if (read.database !== file.db || read.stamp !== file.editSeq) return;
            this.deferred.add(id);
            connectionLog.record('snapshot.deferred', { peerSlot });
        };
    }

    withdraw(id: string) {
        this.reads.delete(id);
        this.queued.delete(id);
        this.deferred.delete(id);
        void this.channel.withdraw(id).catch(this.attempt.failed);
    }

    changed(state: CatalogState) {
        if (!this.attempt.current() || !this.channel) return;
        const becameReady = state.ready && !this.view?.ready;
        const requested = state.requested;
        const cancel = () => {
            if (requested && this.attempt.current() && this.view?.requested === requested) this.host.restart();
        };
        // Other offers and heartbeat replies must never extend the deadline.
        if (requested !== this.view?.requested) {
            clearTimeout(this.importTimeout);
            if (requested) this.importTimeout = window.setTimeout(cancel, catalogTransferTimeoutMs);
        }
        this.view = { ...state, request: this.channel.request, cancel };
        this.host.observer()?.changed(this.view);
        if (becameReady) {
            connectionLog.record('peer.online', this.elapsed());
            this.attempt.ready();
        } else this.host.notify();
        if (state.ready) {
            for (const id of this.queued) this.refresh(id);
            this.queued.clear();
        }
    }

    received(offer: Offer, bytes: ArrayBuffer) {
        if (!this.attempt.current() || !this.channel) return;
        this.awaitingUnlock = offer.id;
        this.host.observer()?.received(offer, bytes);
    }

    probe() { this.channel.probe(); }

    stop() {
        clearTimeout(this.importTimeout);
        this.channel.stop();
    }
}
