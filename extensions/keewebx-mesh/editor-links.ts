import { check, encode, hash, nonce, type Identity } from '@keewebx/crypto';
import type { DeviceRoster } from '@keewebx/mesh';
import { ownerTag, type ShareSource, type VaultReportEvents } from '@keewebx/sync/catalog';
import type { FileModel } from 'models/file-model';
import { vaultRoot } from 'app/vault-sync-host';
import { isRosterMember, sameLink } from './device-groups';
import { memberAdmission, editorAllowed } from './editor-authorization';
import { policyOrder, signEditorPolicy, verifyEditorPolicy, type EditorPolicy } from './editor-policy';
import { scope, sourceDevice, seedBase } from './enrollment';
import * as store from './store';
import type { Device, Peer, VaultState } from './store';
import { vaultAudience } from './vault-audience';

type LocalCopy = { id: string; shareSource?: ShareSource | null };
type Send = Parameters<VaultReportEvents['ready']>[0];
interface Channel {
    device: Device;
    send: Send;
    current(): boolean;
    sent: Map<string, string>;
}

async function membership() {
    const [directory, snapshot, me] = await Promise.all([
        store.deviceDirectory({ includeRosterVersion: true }), store.storedRoster(), store.deviceIdentity()
    ]);
    const roster = snapshot?.roster;
    check(roster && directory.rosterVersion === roster.version && !directory.pendingOwnership &&
        directory.network.networkId === roster.networkId && directory.network.ownerKey === roster.ownerKey &&
        memberAdmission(roster, me.publicKey) !== undefined, 'missing editor roster');
    const browsers = directory.devices.filter(d => isRosterMember(d) && d.networkId === roster.networkId &&
        d.ownerKey === roster.ownerKey && d.kind !== 'headless' &&
        memberAdmission(roster, d.key) === (d.admission ?? null));
    return { roster, browsers, me, transfers: snapshot.transfers ?? [] };
}

// A normal rejoin cannot replace a pinned authority. Only verified, committed
// network ownership transfers can change that authority's admission in place.
function newer(previous: EditorPolicy | undefined, next: EditorPolicy, transfers: readonly store.CommittedTransfer[]) {
    if (policyOrder(previous, next) === 'newer') return true;
    if (!previous || previous.owner !== next.owner || previous.networkId !== next.networkId ||
        previous.vault !== next.vault || previous.version >= next.version) return false;
    let admission = previous.ownerAdmission;
    for (const { transfer: { offer } } of transfers) {
        if (offer.networkId !== next.networkId) continue;
        if (offer.from === next.owner && admission === null) admission = offer.former.admission;
        else if (offer.to === next.owner && admission === offer.toAdmission) admission = null;
    }
    return admission === next.ownerAdmission;
}

function activeSource(record: VaultState, owner: Device, source: ShareSource, vault: string) {
    return record.peers.find(p => p.key === owner.key && p.source?.id === source.id &&
        p.source.owner === source.owner && p.scope === vault && !p.paused && !p.removed && !p.awaitingConsent);
}

// Receiving a decision and disclosing it to a former editor are separate checks.
// A recipient may miss an addition before its own removal. A verified newer
// list can still revoke that recipient, even if the list includes new keys.
function accepts(saved: EditorPolicy | undefined, next: EditorPolicy, context: Awaited<ReturnType<typeof membership>>,
    source: ShareSource) {
    if (!newer(saved, next, context.transfers)) return false;
    const local = next.members.find(m => m.key === context.me.publicKey);
    if (!local) return !!saved;
    return local.id === source.id && local.admission === memberAdmission(context.roster, local.key);
}

// Pin the authenticated route to the full signed decision. A stale or divergent
// roster of editors must never fall back to the ordinary owner sync room.
function binding(policy: EditorPolicy) {
    const { owner, vault, ownerAdmission, networkId, version, members } = policy;
    return hash(encode('editor-binding-v1', owner, vault, networkId, ownerAdmission ?? '', version,
        JSON.stringify(members.map(m => [m.key, m.admission, m.id]))).buffer);
}

export async function editorSecret(record: VaultState, peer: Peer, source: ShareSource | undefined,
    root: string, vault: string) {
    const [{ roster, browsers, me }, policy] = await Promise.all([membership(), verifyEditorPolicy(record.editorPolicy)]);
    check(source && policy.vault === vault && peer.editor === await binding(policy), 'editor binding');
    const owner = await sourceDevice(source, root, browsers);
    const target = browsers.find(d => d.key === peer.key);
    check(owner.key === policy.owner && activeSource(record, owner, source, vault) && target &&
        await store.grantSecret(vault, target.secret) === peer.secret &&
        editorAllowed(policy, roster, me.publicKey, source.id, peer.key), 'editor permission');
    return hash(encode('editor-room-v1', peer.secret, peer.editor).buffer);
}

async function issue(record: VaultState, vault: string, root: string, me: Identity,
    roster: DeviceRoster, browsers: Device[]) {
    const ownerAdmission = memberAdmission(roster, me.publicKey);
    check(ownerAdmission !== undefined, 'unknown owner');
    const audience = await vaultAudience(root, record, browsers, () => false);
    const members = audience.map(({ device, id }) => ({ key: device.key, id, admission: device.admission ?? null }))
        .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const previous = record.editorPolicy;
    if (!previous && !members.length) return;
    if (previous && previous.owner === me.publicKey && previous.vault === vault &&
        previous.networkId === roster.networkId && previous.ownerAdmission === ownerAdmission &&
        previous.members.length === members.length && previous.members.every((member, i) =>
            member.key === members[i].key && member.id === members[i].id && member.admission === members[i].admission)) {
        return verifyEditorPolicy(previous);
    }
    return signEditorPolicy(me, { vault, networkId: roster.networkId, ownerAdmission, members,
        version: (previous?.version ?? 0) + 1 });
}

// Compare only the authorization inputs. A concurrently committed receipt,
// merge ancestor or staged conflict must survive the policy transaction.
function permissions(record: VaultState) {
    const withdrawals = record.editorWithdrawals?.map(w => [w.key, w.admission, w.decision?.signature]);
    return JSON.stringify([record.editorPolicy?.signature, withdrawals, record.copyGrants,
        record.peers.map(p => [p.key, p.secret, p.scope, p.source, p.grantId, p.paused, p.removed, p.awaitingConsent, p.editor])]);
}

// Relay a narrower decision to former editors too, including when the entire
// audience is withdrawn. Never reveal newly granted devices to a former editor.
function narrower(previous: EditorPolicy, next: EditorPolicy) {
    return policyOrder(previous, next) === 'newer' && next.members.every(member =>
        previous.members.some(p => p.key === member.key && p.admission === member.admission && p.id === member.id));
}

function withdrawTargets(record: VaultState, next: EditorPolicy, roster: DeviceRoster) {
    const previous = record.editorPolicy;
    if (!previous || previous.networkId !== next.networkId || previous.owner !== next.owner ||
        previous.vault !== next.vault || previous.ownerAdmission !== next.ownerAdmission) return [];
    const active = new Set(next.members.map(m => m.key));
    const former = (key: string, admission: string | null) =>
        !active.has(key) && memberAdmission(roster, key) === admission;
    // Keep at most one safe signed decision per current admission. A device
    // can reconnect after both its removal and a subsequent, unrelated grant.
    const retained = (record.editorWithdrawals ?? []).filter(m => former(m.key, m.admission))
        .map(({ key, admission, decision = previous }) => ({ key, admission,
            decision: narrower(decision, next) ? next : decision }));
    if (narrower(previous, next)) {
        for (const { key, admission } of previous.members) {
            if (former(key, admission)) retained.push({ key, admission, decision: next });
        }
    }
    return retained;
}

function saveDecision(record: VaultState, policy: EditorPolicy, withdrawn: NonNullable<VaultState['editorWithdrawals']>) {
    record.editorPolicy = policy;
    if (withdrawn.length) record.editorWithdrawals = withdrawn;
    else delete record.editorWithdrawals;
}

const policyKey = (owner: string, vault: string) => owner + '/' + vault;

export class EditorLinks {
    private channels = new Map<string, Channel>();
    // A catalog can advertise a decision before the user opens the shared
    // file. Keep only verified metadata here. Durable state lives in the vault.
    private inbox = new Map<string, EditorPolicy>();
    private running = false;
    private dirty = false;
    private generation = 0;
    constructor(private files: () => Iterable<FileModel>, private source: (file: FileModel) => ShareSource | null | undefined,
        private current: (file: FileModel) => boolean, private changed: (file: FileModel, peers: Peer[]) => void,
        private copies: () => Iterable<LocalCopy> = () => []) {}

    reset() {
        this.generation++;
        this.channels.clear();
        this.inbox.clear();
    }

    session(device: Device, current: () => boolean): VaultReportEvents | undefined {
        if (!isRosterMember(device) || device.kind === 'headless') return;
        let channel: Channel | undefined;
        return {
            ready: send => {
                if (!current()) return;
                channel = { device, current, send, sent: new Map() };
                this.channels.set(device.key, channel);
                this.refresh();
            },
            message: (id, bytes) => {
                if (!channel || !current() || bytes.byteLength > 32768) return;
                void this.receive(channel, id, bytes).catch(() => { /* Ignore invalid or stale claims. */ });
            },
            closed: () => {
                if (this.channels.get(device.key) === channel) this.channels.delete(device.key);
            }
        };
    }

    private async receive(channel: Channel, id: string, bytes: ArrayBuffer) {
        const policy = await verifyEditorPolicy(JSON.parse(new TextDecoder().decode(bytes)));
        const membershipState = await membership();
        const { roster, browsers, me, transfers } = membershipState;
        const sender = browsers.find(d => sameLink(d, channel.device));
        if (!sender || this.channels.get(sender.key) !== channel || !channel.current() ||
            policy.vault !== id || policy.networkId !== roster.networkId || policy.owner === me.publicKey ||
            memberAdmission(roster, policy.owner) !== policy.ownerAdmission) return;
        const listed = (key: string) => policy.members.some(m => m.key === key &&
            m.admission === memberAdmission(roster, key));
        // A removed recipient can carry the signed withdrawal to another
        // removed recipient. Such a frame may only narrow a pinned decision.
        if (sender.key !== policy.owner && !listed(sender.key) && listed(me.publicKey)) return;
        const key = policyKey(policy.owner, id);
        if (!newer(this.inbox.get(key), policy, transfers)) return;
        await this.rememberClosed(policy, membershipState);
        if (!channel.current() || this.channels.get(sender.key) !== channel ||
            !newer(this.inbox.get(key), policy, transfers)) return;
        if (this.inbox.size >= 64) this.inbox.delete(this.inbox.keys().next().value!);
        this.inbox.set(key, policy);
        this.refresh();
    }

    // A catalog may stay open with a closed vault. Persist the decision on
    // an already enrolled copy, but never start a new link until unlock has
    // validated its KDBX root and source offer. The vault stays encrypted.
    private async rememberClosed(policy: EditorPolicy, context: Awaited<ReturnType<typeof membership>>) {
        const { roster, browsers } = context;
        const owner = browsers.find(d => d.key === policy.owner);
        if (!owner) return;
        const open = (id: string) => Array.from(this.files()).some(file => file.id === id && this.current(file));
        for (const { id, shareSource: source } of this.copies()) {
            if (!source || open(id) || source.owner !== await ownerTag(owner, source.id)) continue;
            const record = await store.state(id);
            if (!activeSource(record, owner, source, policy.vault) ||
                !accepts(record.editorPolicy, policy, context, source)) continue;
            await store.update(id, (live, tx, read) => {
                if (open(id)) return;
                check(permissions(record) === permissions(live), 'editor grants changed');
                store.assertEditorRoster(tx, read, roster);
                store.assertDeviceLinks(tx, read, [owner], 'membership');
                saveDecision(live, policy, withdrawTargets(live, policy, roster));
                for (const peer of live.peers) if (peer.editor) peer.paused = true;
            });
        }
    }

    refresh() {
        this.dirty = true;
        if (this.running) return;
        this.running = true;
        void this.drain();
    }

    private async drain() {
        try {
            while (this.dirty) {
                this.dirty = false;
                const generation = this.generation;
                for (const file of Array.from(this.files())) {
                    if (generation !== this.generation) break;
                    if (!this.current(file)) continue;
                    try { await this.reconcile(file, generation); }
                    catch { /* Closed file or changed roster. Retry on next catalog or grant change. */ }
                }
            }
        } finally { this.running = false; }
    }

    private async reconcile(file: FileModel, generation: number) {
        const id = file.id, source = this.source(file), db = file.db;
        const current = () => check(generation === this.generation && file.id === id &&
            file.db === db && this.current(file) && this.source(file) === source, 'inactive editor');
        const record = await store.state(id);
        if (!source && !record.copyGrants?.length && !record.editorPolicy) return;
        current();
        const root = vaultRoot(file);
        const [vault, context] = await Promise.all([scope(file), membership()]);
        const { roster, browsers, me } = context;
        const before = permissions(record);
        let policy: EditorPolicy | undefined;
        const grants: Peer[] = [];
        let withdrawn = record.editorWithdrawals ?? [];
        let localEditor = true;
        if (!source) {
            policy = await issue(record, vault, root, me, roster, browsers);
        } else {
            const owner = await sourceDevice(source, root, browsers);
            const original = activeSource(record, owner, source, vault);
            if (!original) return;
            const next = this.inbox.get(policyKey(owner.key, vault));
            const saved = record.editorPolicy && await verifyEditorPolicy(record.editorPolicy);
            const listed = (p: EditorPolicy) => p.members.some(m => m.key === me.publicKey &&
                m.id === source.id && m.admission === memberAdmission(roster, me.publicKey));
            policy = next && accepts(saved, next, context, source) ? next : saved;
            if (!policy || policy.vault !== vault || policy.owner !== owner.key ||
                policy.networkId !== roster.networkId || memberAdmission(roster, owner.key) !== policy.ownerAdmission) return;
            localEditor = listed(policy);
            const editor = await binding(policy);
            for (const device of browsers) {
                if (!editorAllowed(policy, roster, me.publicKey, source.id, device.key)) continue;
                grants.push({ key: device.key, name: device.name, scope: vault, editor,
                    secret: await store.grantSecret(vault, device.secret), grantId: nonce() });
            }
        }
        if (!policy) return;
        current();
        const targets = new Map(grants.map(p => [p.key, p]));
        const changed = record.peers.some(p => p.editor && !p.paused && targets.get(p.key)?.editor !== p.editor) ||
            grants.some(g => !record.peers.some(p => p.key === g.key && (!p.editor ||
                (p.editor === g.editor && !p.paused && p.secret === g.secret))));
        if (policy.signature !== record.editorPolicy?.signature) withdrawn = withdrawTargets(record, policy, roster);
        if (changed || policy.signature !== record.editorPolicy?.signature) {
            await store.update(id, (live, tx, read) => {
                current();
                check(permissions(live) === before, 'editor grants changed');
                store.assertEditorRoster(tx, read, roster);
                store.assertDeviceLinks(tx, read, browsers, 'membership');
                saveDecision(live, policy, withdrawn);
                const original = live.peers.find(p => p.source && p.key === policy.owner);
                for (const p of live.peers) {
                    if (p.editor && !targets.has(p.key)) p.paused = p.removed = true;
                }
                for (const grant of grants) {
                    const existing = live.peers.find(p => p.key === grant.key);
                    if (existing) {
                        if (!existing.editor || existing.secret !== grant.secret) continue;
                        // Preserve the last shared ancestor and both sides of a pending review.
                        existing.editor = grant.editor;
                        delete existing.paused;
                        delete existing.removed;
                    } else {
                        if (original?.base && original.head) seedBase(grant, original.base, original.head);
                        live.peers.push(grant);
                    }
                }
            }, undefined, undefined, current);
            current();
            if (changed) this.changed(file, (await store.state(id)).peers);
        }
        current();
        for (const device of browsers) {
            const channel = this.channels.get(device.key);
            if (!channel || !channel.current() || !sameLink(channel.device, device)) continue;
            const recipient = (m: { key: string; admission: string | null }) =>
                m.key === device.key && m.admission === (device.admission ?? null);
            const decision = localEditor && policy.members.some(recipient) ? policy : withdrawn.find(recipient)?.decision;
            if (!decision) continue;
            const key = policyKey(policy.owner, vault);
            if (channel.sent.get(key) === decision.signature) continue;
            channel.sent.set(key, decision.signature);
            const bytes = new TextEncoder().encode(JSON.stringify(decision)).buffer;
            void channel.send(vault, bytes).catch(() => channel.sent.delete(key));
        }
    }
}
