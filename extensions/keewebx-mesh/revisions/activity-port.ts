import { check, isDigest, nonce } from '@keewebx/crypto';
import { offerId, ownerTag, type ShareSource } from '@keewebx/sync/catalog';
import type { HistoryPort } from '@keewebx/sync/replication';
import { isRosterMember, sameLink } from '../device-groups';
import { vaultStateKey } from '../records';
import { assertDeviceLinks, cacheDb, findDevice, state,
    type Device, type Peer, type VaultState } from '../store';
import { activityStore, type Activity } from './activity';
import { canOfferHistory, confirmedEditor, decodeHistory, encodeHistory } from './activity-sharing';
import type { CheckWrite, Guard, Operation } from './transaction';

// Resolve IDs before opening IndexedDB, then validate the reviewed roster
// and the live grants in the very same transaction that enables sharing.
export async function prepareHistory(root: string, vaultId: string, members: readonly Device[]) {
    const ids = await Promise.all(members.map(member => offerId(member, root)));
    return (record: VaultState, store: IDBObjectStore, read: Operation<void>['read']) => {
        check(members.every(isRosterMember) && new Set(members.map(member => member.key)).size === members.length,
            'invalid roster');
        const networkId = members[0]?.networkId;
        check(isDigest(networkId) && members.some(member => member.kind !== 'headless'), 'no Mesh editors');
        assertDeviceLinks(store, read, members, 'roster');
        for (const [index, member] of members.entries()) {
            const grant = record.copyGrants?.find(g => g.key === member.key && g.sync && g.id === ids[index]);
            const peer = record.peers.find(p => p.key === member.key);
            check(grant && peer && !peer.source && !peer.paused && !peer.removed && peer.scope === vaultId &&
                member.networkId === networkId, 'vault not shared with all members');
        }
        record.historyShare = { vaultId, networkId, id: nonce() };
    };
}

interface HistoryLink {
    fileId: string;
    root: string;
    vaultId: string;
    device: Device;
    link: Peer;
    source?: ShareSource;
    current: Guard;
}

// The editor channel is already bound to this peer and unlocked root. A
// manual link, a backup or the recipient of a copy cannot publish history.
export function activityPort({ fileId, root, vaultId, device, link, source, current }: HistoryLink): HistoryPort | undefined {
    if (device.kind === 'headless' || !isRosterMember(device)) return;
    const journal = activityStore(fileId, vaultId);
    let outgoing: { heads: Set<string>; authorize: () => Promise<void> } | undefined;
    let incoming: { rows: Activity[]; missing: string[]; validate: CheckWrite } | undefined;
    let publishing = 0, receiving = 0;

    async function member() {
        current();
        const active = await findDevice(device.key);
        check(active && isRosterMember(active) && active.kind !== 'headless' && sameLink(active, device), 'member changed');
        current();
    }

    async function include(batch: NonNullable<typeof incoming>, copy?: { head: string; bytes: ArrayBuffer }) {
        const next = batch.missing[0];
        const prefix = next ? batch.rows.slice(0, batch.rows.findIndex(row => row.prior === next)) : batch.rows;
        if (!prefix.length) return;
        await journal.include(await cacheDb(), prefix, () => {
            current();
            check(incoming === batch, 'history replaced');
        }, batch.validate, copy);
    }

    return {
        async offer() {
            if (source) return;
            const generation = ++publishing;
            outgoing = undefined;
            current();
            const record = await state(fileId);
            if (!record.historyShare) return;
            const id = await offerId(device, root);
            if (!canOfferHistory(record, device, link, id, vaultId)) return;
            const permission = record.historyShare.id;
            const head = confirmedEditor(record, device, link, vaultId)!.head!;
            const rows: Activity[] = [];
            let expected = head;
            // Never bridge an interval without a recorded predecessor.
            for (const row of await journal.list(await cacheDb(), current)) {
                if (row.head !== expected) break;
                rows.push(row);
                expected = row.prior;
            }
            if (!rows.length || generation !== publishing) return;
            const authorize = async () => {
                await member();
                const latest = await state(fileId);
                current();
                check(generation === publishing && latest.historyShare?.id === permission &&
                    canOfferHistory(latest, device, link, id, vaultId) &&
                    confirmedEditor(latest, device, link, vaultId)?.head === head, 'history grant changed');
            };
            outgoing = { heads: new Set(rows.map(row => row.prior)), authorize };
            return { manifest: encodeHistory(vaultId, rows), authorize };
        },
        async provide(head) {
            const batch = outgoing;
            if (!batch?.heads.has(head)) return;
            await batch.authorize();
            const { bytes } = await journal.read(await cacheDb(), head, current);
            return { bytes, authorize: batch.authorize };
        },
        async missing(manifest) {
            if (!source) return [];
            const generation = ++receiving;
            incoming = undefined;
            await member();
            check(source.id === await offerId(device, root) && source.owner === await ownerTag(device, source.id), 'wrong source');
            const confirmed = (record: VaultState) => {
                const peer = confirmedEditor(record, device, link, vaultId);
                check(peer?.source?.owner === source.owner && peer.source.id === source.id && peer.head, 'not the owner');
                return peer.head;
            };
            const head = confirmed(await state(fileId));
            const rows = await decodeHistory(vaultId, head, manifest);
            const missing = await journal.missing(await cacheDb(), rows, current);
            if (generation !== receiving) return [];
            const validate: CheckWrite = ({ store, read }) => {
                assertDeviceLinks(store, read, [device], 'membership');
                read(store.get(vaultStateKey(fileId)), record => check(confirmed(record) === head, 'stale version'));
            };
            incoming = { rows, missing, validate };
            await include(incoming);
            return [...missing];
        },
        async accept(head, bytes) {
            const batch = incoming;
            check(batch && batch.missing[0] === head, 'unexpected history');
            await member();
            batch.missing.shift();
            try { await include(batch, { head, bytes }); }
            catch (error) {
                if (incoming === batch) incoming = undefined;
                throw error;
            }
        }
    };
}
