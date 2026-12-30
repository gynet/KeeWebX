import { check, encode, hash, isDigest, type Identity } from '@keewebx/crypto';
import type { VerifiedMembership } from '@keewebx/mesh';
import type { ConnectVaultBinding } from 'app/extension-host/sync-contribution';
import { vaultRoot } from 'app/vault-sync-host';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { watchFileChanges } from 'storage/file-changes';
import { clean, recoveryGuard } from './host';
import { scope } from './enrollment';
import { runtime } from './runtime';
import { cacheDb, readConnectSnapshot } from './store';
import { assertSameProfile, verifyConnectProfile, type ConnectProfile } from './connect-profile';
import { enrollConnect } from './connect-enrollment';

interface Consent {
    readonly memberKey: string;
    readonly nodeKey: string;
    readonly origin: string;
    readonly permission: VerifiedMembership;
}

const display = ({ key, name }: { key: string; name: string }) => Object.freeze({ key, name });

// Even the bundled adapter only needs channel authentication and specific
// Connect signatures. Never offer a general-purpose Mesh or vault signer.
function signer(me: Identity, profile: ConnectProfile, vaultId: string, checkLive: () => void,
    consent: () => Consent | undefined, verify: () => Promise<void>): Identity {
    const { role, networkId, ownerKey, rosterSignature } = profile;
    return Object.freeze({
        publicKey: me.publicKey,
        async sign(input: Uint8Array<ArrayBuffer>) {
            checkLive();
            const bytes = Uint8Array.from(input);
            const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            check(Array.isArray(frame) && frame[0] === 'kwx/pair/1', 'Connect signature required');
            const [, purpose] = frame;
            const grant = consent();
            let allowed = false;
            if (purpose === 'proof' || purpose === 'message') {
                allowed = isDigest(frame[2]) && frame[3] === me.publicKey && (purpose === 'proof' ||
                    Array.isArray(frame[5]) && ['approve', 'saved', 'connect.fill.v2', 'control', 'offer',
                        'check', 'ok'].includes(frame[5][0]));
            } else if (purpose === 'kwx/mesh/connect/1') {
                allowed = role === 'owner' && frame[2] === networkId && frame[3] === ownerKey &&
                    frame[7] === 'connect' && frame[8] === 'fill';
            } else if (grant && purpose === 'kwx/connect-live/1' && role === 'owner') {
                allowed = frame[2] === 'fill-once' && frame[6] === networkId && frame[7] === rosterSignature &&
                    frame[8] === ownerKey && frame[11] === grant.nodeKey && frame[12] === grant.memberKey &&
                    frame[14] === vaultId && frame[13] === await hash(encode('kwx/connect-site/1', frame[3], grant.origin).buffer);
            } else if (grant && purpose === 'kwx/connect-live/reply/1' && role === 'member') {
                allowed = frame[2] === 'kwx/connect-live/request/1' && frame[7] === grant.memberKey &&
                    frame[5] === await hash(encode('kwx/connect-site/1', frame[3], grant.origin).buffer);
            }
            check(allowed, 'Connect operation denied');
            // Check committed rights after the UI decision and again before
            // signing a response. Another tab may have withdrawn permission.
            if (purpose !== 'proof') await verify();
            checkLive();
            const signature = await me.sign(bytes);
            checkLive();
            return signature;
        }
    });
}

export function listConnectVaults(model: AppModel): readonly FileModel[] {
    return [...model.files].filter(file => clean(model, file));
}

export async function openConnect(model: AppModel, file: FileModel, signal: AbortSignal): Promise<ConnectVaultBinding> {
    signal.throwIfAborted();
    const sync = runtime(model);
    const lease = sync.dependency.read().signal;
    const info = model.fileInfos.get(file.id);
    check(lease && !lease.aborted && info && clean(model, file), 'Unlock a saved Mesh vault');
    const lifetime = new AbortController();
    const active = AbortSignal.any([lease, signal, lifetime.signal]);
    const { id, editSeq } = file;
    const source = info.shareSource ? { ...info.shareSource } : undefined;
    const guard = recoveryGuard(model, file, () => {
        check(!active.aborted && sync.dependency.read().signal === lease &&
            model.fileInfos.get(id) === info && source?.id === info.shareSource?.id &&
            source?.owner === info.shareSource?.owner && file.editSeq === editSeq && clean(model, file),
            'Connect vault changed');
    });
    function current() {
        try { guard(); return true; }
        catch { lifetime.abort(); return false; }
    }
    function checkLive() { check(current(), 'Connect session unavailable'); }
    const root = vaultRoot(file);
    const [db, vaultId] = await Promise.all([cacheDb(), scope(file)]);
    checkLive();
    const first = await readConnectSnapshot(db, id, source, checkLive);
    const profile = await verifyConnectProfile(first, vaultId, root, source);
    checkLive();
    const { role, networkId, ownerKey, revision, rosterSignature, shares, nodes } = profile;
    const me = first.identity;
    const network = sync.config.network;
    const transport = sync.transport;
    const directory = Object.freeze({
        network: Object.freeze({ phase: 'joined' as const, role, networkId, ownerKey, revision }),
        devices: profile.devices
    });
    async function verifyDirectory() {
        checkLive();
        try {
            const next = await readConnectSnapshot(db, id, source, checkLive);
            check(next.identity.publicKey === me.publicKey, 'Connect identity changed');
            assertSameProfile(profile, await verifyConnectProfile(next, vaultId, root, source));
            checkLive();
        } catch {
            lifetime.abort();
            throw Error('Connect permission unavailable');
        }
    }

    let consent: Consent | undefined;
    let pending = false;
    function authorized(memberKey: string, nodeKey: string) {
        return current() && consent?.memberKey === memberKey && consent.nodeKey === nodeKey;
    }
    async function enroll(memberKey: string, nodeKey: string, origin: string, cancel: AbortSignal) {
        const link = shares.get(memberKey);
        check(link && nodes.has(nodeKey) && !consent && !pending, 'Connect enrollment unavailable');
        pending = true;
        try {
            const permission = await enrollConnect({ memberKey, nodeKey, origin, networkId, ownerKey, vaultId,
                rosterSignature, identity: me, secret: link.device.secret, transport, network,
                signal: AbortSignal.any([active, cancel]), current: checkLive, verify: verifyDirectory });
            checkLive();
            cancel.throwIfAborted();
            consent = { memberKey, nodeKey, origin, permission };
        } finally { pending = false; }
    }
    const binding: ConnectVaultBinding = {
        role, networkId, ownerKey, vaultId, vaultOwnerKey: ownerKey, rosterSignature,
        signal: active, network, transport,
        identity: signer(me, profile, vaultId, checkLive, () => consent, verifyDirectory),
        members: Object.freeze(role === 'owner' ? [...shares.values()].map(link => display(link.device)) : []),
        nodes: Object.freeze([...nodes.values()].map(display)),
        membership: Object.freeze({
            checkpoint: Object.freeze({ ownerKey, vaultId }),
            guard(peer: string) {
                const approved = consent;
                check(approved && peer === approved.memberKey && current(), 'Connect approval required');
                const requireScope = approved.permission.guard(peer);
                return (action: 'read' | 'forward') => {
                    check(approved === consent && current(), 'Stale Connect approval');
                    profile.membership?.guard(peer)(action);
                    requireScope(action);
                };
            }
        }),
        current,
        database: () => current() ? file.db : undefined,
        directory() { checkLive(); return directory; },
        verifyDirectory, authorized,
        async authorizeMember(memberKey, nodeKey, origin, cancel) {
            check(role === 'owner', 'Owner required');
            await enroll(memberKey, nodeKey, origin, cancel);
        },
        async acceptMembership(nodeKey, origin, cancel) {
            check(role === 'member', 'Member required');
            await enroll(me.publicKey, nodeKey, origin, cancel);
        },
        getNodeSecret(key) {
            check(consent && authorized(consent.memberKey, key), 'Node not approved');
            return nodes.get(key)!.secret;
        },
        getMemberSecret(key) {
            check(role === 'owner' && consent && authorized(key, consent.nodeKey), 'Member not approved');
            return shares.get(key)!.device.secret;
        },
        getOwnerSecret() {
            check(role === 'member' && consent && authorized(me.publicKey, consent.nodeKey), 'Owner not approved');
            return shares.get(me.publicKey)!.device.secret;
        }
    };
    const changed = () => { current(); };
    const stop = watchFileChanges(db, id, () => { void verifyDirectory().catch(() => lifetime.abort()); },
        kind => kind === 'update' || kind === 'removed' || kind === 'primary');
    file.on('change', changed);
    active.addEventListener('abort', () => {
        consent = undefined;
        stop();
        file.off('change', changed);
    }, { once: true });
    return Object.freeze(binding);
}
