import { headlessPeer } from './headless-subscriptions';
import { disableNotifications, pruneNotificationPeers } from 'app/extension-host/notifications';
import { check, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { ConnectMembers, verifyConnectMember } from '@keewebx/mesh/connect';
import { assertNetworkCurrent, rosterClient, vaultMembership, verifyDeviceRoster } from '@keewebx/mesh';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import { vaultRoot } from 'app/vault-sync-host';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { offerId } from '@keewebx/sync/catalog';
import { scope, sourceDevice } from './enrollment';
import { canAccessDevices, clean, ownsVault } from './host';
import { isRosterMember, sameLink } from './device-groups';
import { runtime } from './runtime';
import { cacheDb, readAutofillDirectory, readConnectSnapshot, state } from './store';
import { verifiedShare } from './connect-profile';
import { commitAccess, contact, localKey, localState, lookupAudience, lookupProtocol, maxConnectBrowsers,
    allowedSite, permitsCopy, remoteState, signLookup, verifyLookup, type Permission } from './autofill-records';
import { openLookup } from './autofill-lookup';

// The bundled Connect adapter cannot sign a roster, vault grant, sync write or backup.
function channelIdentity(me: Identity, role: 'owner' | 'member' | 'lookup', networkId: string, current: () => void): Identity {
    function permitted(fields: unknown) {
        if (!Array.isArray(fields)) return false;
        if (role === 'lookup') {
            return fields.length === 3 && fields[0] === lookupProtocol && isDigest(fields[2]) &&
                ['ready', 'matches', 'denied', 'result', 'done', 'ack'].includes(fields[1]);
        }
        return fields[0] === 'connect.fill.v2' || (role === 'owner' && (
            ['approve', 'saved', 'directory'].includes(fields[0]) ||
            (fields.length === 3 && fields[0] === 'join' && isDigest(fields[1]) && fields[2] === networkId)));
    }
    return Object.freeze({
        publicKey: me.publicKey,
        async sign(input: Uint8Array<ArrayBuffer>) {
            current();
            const bytes = Uint8Array.from(input);
            const frame = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            check(Array.isArray(frame) && frame[0] === 'kwx/pair/1' && isDigest(frame[2]) && frame[3] === me.publicKey &&
                (frame[1] === 'proof' || (frame[1] === 'message' && permitted(frame[5]))), 'Unsupported Connect signature');
            const result = await me.sign(bytes);
            current();
            return result;
        }
    });
}

export async function openAutofill(model: AppModel, cancel: AbortSignal): Promise<AutofillHost> {
    const sync = runtime(model);
    const lease = sync.dependency.read().signal;
    check(lease && canAccessDevices(model), 'Mesh unavailable');
    const signal = AbortSignal.any([lease, cancel]);
    function current() {
        check(!signal.aborted && canAccessDevices(model) && sync.dependency.read().signal === lease,
            'Mesh access changed');
    }
    current();
    const directory = await readAutofillDirectory(current);
    const { network, devices, me } = directory;
    const { networkId, ownerKey, role } = network;
    const owner = role === 'owner';
    check(network.phase === 'joined' && networkId && ownerKey && (owner || role === 'member') &&
        owner === (me.publicKey === ownerKey), 'Active network required');
    const roster = directory.roster && await verifyDeviceRoster(directory.roster, { networkId, ownerKey });
    const members = new Map(roster?.members.map(member => [member.key, member]));
    const self = roster && rosterClient(roster, me.publicKey);
    check(owner ? !roster || roster.version === network.revision : self?.role === 'member',
        'Invalid Connect roster');
    const peers = devices.filter(d => {
        if (!isRosterMember(d) || d.key === me.publicKey || d.kind === 'headless' ||
            d.networkId !== networkId || d.ownerKey !== ownerKey) return false;
        const member = members.get(d.key);
        return d.key === ownerKey ? d.admission === undefined :
            member && member.kind !== 'headless' && member.admission === d.admission;
    });
    const issuer = peers.find(p => p.key === ownerKey);
    check(owner || issuer, 'Unknown network owner');
    const key = localKey(networkId, ownerKey, me.publicKey);
    const local = await localState(key);
    const remote = issuer && await remoteState(me.publicKey, issuer);
    const clients: AutofillLink[] = [];
    for (const { member, secret } of owner ? local.clients : remote?.clients ?? []) {
        const { clientKey, admission, origin } = await verifyConnectMember(member,
            { ...member, ownerKey, networkId });
        check(!devices.some(d => d.key === clientKey) && !members.has(clientKey) && clientKey !== me.publicKey &&
            !clients.some(c => c.clientKey === clientKey || c.admission === admission) &&
            isDigest(secret) && allowedSite(origin), 'Invalid restricted client');
        clients.push(Object.freeze({ ownerKey, networkId, clientKey, admission, origin, secret }));
    }
    current();

    // Only the committed, authenticated directory can retire old bindings.
    const nodes = devices.flatMap(d => {
        const peer = headlessPeer(d);
        return peer && peer.networkId === networkId && peer.ownerKey === ownerKey ? [peer] : [];
    });
    void pruneNotificationPeers(networkId, [...clients, ...nodes]).catch(() => {});

    async function verify() {
        current();
        const fresh = await readAutofillDirectory(current);
        assertNetworkCurrent(network, fresh.network);
        check(me.publicKey === fresh.me.publicKey && fresh.roster?.signature === roster?.signature &&
            peers.every(peer => fresh.devices.some(d => sameLink(d, peer) && isRosterMember(d) && d.kind !== 'headless')) &&
            (await localState(key)).revision === local.revision &&
            (!issuer || (await remoteState(me.publicKey, issuer))?.revision === remote?.revision), 'Access changed');
        current();
    }
    async function commit(next: typeof local, pairingActive?: () => boolean) {
        await verify();
        await commitAccess(key, me, peers, next, () => {
            current();
            if (pairingActive) check(pairingActive(), 'Pairing cancelled');
        });
        sync.peerSessions.broadcastRoster();
    }
    const find = (admission: string) => clients.some(c => c.admission === admission);
    const bindRoutes = (link: AutofillLink, routes: ReadonlyMap<string, string>) => Promise.all(peers.map(async peer => {
        const secret = routes.get(peer.key);
        check(isDigest(secret) && secret !== link.secret, 'Missing scoped route');
        return { key: peer.key, binding: await contact(peer), admission: peer.admission, secret };
    }));
    async function ownPermission(file: FileModel, link: AutofillLink) {
        if (file.demo || !ownsVault(model, file)) return;
        const vaultId = await scope(file);
        const permission = local.permissions.find(p => p.admission === link.admission &&
            p.vaultId === vaultId && p.fileId === file.id);
        if (permission?.lookup) {
            if (permission.lookup.audience !== await lookupAudience(link)) return;
            await verifyLookup(me.publicKey, permission);
        }
        return permission;
    }

    async function access(file: FileModel, link: AutofillLink, mode?: 'inspect' | 'lookup') {
        if (file.demo || !clean(model, file)) return;
        const lookup = mode === 'lookup';
        const { admission } = link;
        if (ownsVault(model, file)) {
            const permission = await ownPermission(file, link);
            if (!permission || (lookup && !permission.lookup)) return;
            return { issuer: me.publicKey, vaultId: permission.vaultId, decision: permission.decision,
                pin: permission.decision };
        }
        const vaultId = await scope(file);
        const source = model.fileInfos.get(file.id)?.shareSource;
        if (!source) return;
        const root = vaultRoot(file);
        const peer = await sourceDevice(source, root, peers);
        const policy = await remoteState(me.publicKey, peer);
        const permission = policy?.permissions.find(p => p.admission === admission && p.offer === source.id);
        if (!policy || !permission || (lookup && !permission.lookup) ||
            (permission.lookup && permission.lookup !== await lookupAudience(link))) return;
        const snapshot = await readConnectSnapshot(await cacheDb(), file.id, source, current);
        assertNetworkCurrent(network, snapshot.network);
        if (snapshot.head) {
            const { checkpoint, list } = snapshot.head;
            const acl = await vaultMembership(vaultId, peer.key, checkpoint).accept(list);
            check(acl.checkpoint.digest === checkpoint.digest, 'Stale vault membership');
            acl.guard(me.publicKey)('read');
            acl.guard(me.publicKey)('forward');
        }
        const share = await verifiedShare(snapshot.record, peer, vaultId, root, source);
        if (!share) return;
        if (mode === 'inspect') {
            const bound = policy.copies[permission.decision];
            check(!!bound, 'Copy not yet verified');
            if (bound !== share.grantId) return;
        } else if (!await permitsCopy(me.publicKey, peer, policy, permission.decision, share.grantId)) return;
        // The vault issuer may differ from the network owner. Pin both the decision and its copy.
        return { issuer: peer.key, vaultId, decision: permission.decision,
            pin: [policy.signature, permission.decision, share.grantId].join('/') };
    }

    const atBrowserLimit = clients.length >= maxConnectBrowsers;
    const host: AutofillHost = {
        identity: channelIdentity(me, role, networkId, current), network: sync.config.network, transport: sync.transport,
        signal, owner, networkId, clients: Object.freeze(clients), atBrowserLimit,
        providers: Object.freeze([ownerKey, ...peers.filter(p => p.key !== ownerKey).map(p => p.key)]),
        verify,
        async register(link, routes, pairingActive) {
            await verify();
            check(!atBrowserLimit, 'Connect browser limit reached');
            check(owner && !members.has(link.clientKey) && isDigest(link.secret) && allowedSite(link.origin) && !find(link.admission) &&
                !clients.some(c => c.clientKey === link.clientKey), 'Restricted pairing refused');
            const admissions = new ConnectMembers(me, () => directory);
            try {
                const { member } = await admissions.admit(link, signal);
                const providers = await bindRoutes(link, routes);
                await commit({ ...local, clients: [...local.clients, { member, secret: link.secret, providers }] }, pairingActive);
            } finally { admissions.close(); }
        },
        async updateProviders(admission, routes, active = () => true) {
            const link = clients.find(c => c.admission === admission);
            const registered = local.clients.find(c => c.member.admission === admission);
            check(owner && link && registered, 'Network owner required');
            await verify();
            check(active(), 'Directory cancelled');
            const providers = [...registered.providers];
            const eligible = [ownerKey];
            for (const route of await bindRoutes(link, routes)) {
                const known = providers.find(p => p.key === route.key);
                if (known) {
                    if (known.binding !== route.binding || known.secret !== route.secret ||
                        (known.admission !== undefined && known.admission !== route.admission)) continue;
                } else {
                    // Keep old pins to exclude a rejoining key. Bound the history per
                    // browser and require a new browser pairing once it is full.
                    if (providers.length >= 64) continue;
                    providers.push(route);
                }
                if (eligible.length < 64) eligible.push(route.key);
            }
            check(active(), 'Directory cancelled');
            if (providers.length !== registered.providers.length) {
                await commit({ ...local, clients: local.clients.map(c =>
                    c === registered ? { ...c, providers } : c) }, active);
            }
            return Object.freeze(eligible);
        },
        async remove(admission) {
            check(owner && find(admission), 'Network owner required');
            await commit({ ...local, clients: local.clients.filter(c => c.member.admission !== admission),
                permissions: local.permissions.filter(p => p.admission !== admission) });
            await disableNotifications(clients.find(c => c.admission === admission)!, true).catch(() => {});
        },
        async grant(file, admission, allow, protocol) {
            const link = clients.find(c => c.admission === admission);
            check(ownsVault(model, file) && link && !file.demo, 'Vault owner required');
            check(protocol === undefined || protocol === lookupProtocol, 'Unknown autofill scope');
            const permissions = local.permissions.filter(p => !(p.fileId === file.id && p.admission === admission));
            if (allow) {
                check(clean(model, file), 'Save the vault before sharing');
                const root = vaultRoot(file);
                const vaultId = await scope(file);
                const record = await state(file.id);
                const copies: Permission['copies'] = [];
                for (const peer of peers) {
                    if (await verifiedShare(record, peer, vaultId, root)) {
                        copies.push({ key: peer.key, binding: await contact(peer), offer: await offerId(peer, root) });
                    }
                }
                check(clean(model, file) && ownsVault(model, file) && vaultRoot(file) === root, 'Vault changed');
                const permission: Permission = { decision: nonce(), fileId: file.id, vaultId, admission, copies };
                if (protocol === lookupProtocol) {
                    permission.lookup = await signLookup(me, permission, await lookupAudience(link));
                }
                permissions.push(permission);
            }
            await commit({ ...local, permissions });
            if (!allow || !protocol) await disableNotifications(link).catch(() => {});
        },
        async granted(file, admission) {
            return !!await host.permission(file, admission);
        },
        async permission(file, admission) {
            const link = clients.find(c => c.admission === admission);
            if (!link) return;
            const permission = await ownPermission(file, link);
            if (permission) return permission.lookup ? lookupProtocol : 'fill';
        },
        async allows(file, admission, mode) {
            const link = clients.find(c => c.admission === admission);
            return !!link && !!await access(file, link, mode);
        },
        async lookup(admission, cancel) {
            const link = clients.find(c => c.admission === admission);
            check(link, 'Unknown Connect admission');
            const lease = await openLookup(model, host, link, cancel, file => access(file, link, 'lookup'));
            const identity = channelIdentity(me, 'lookup', networkId,
                () => check(lease.current(), 'Expired lookup permission'));
            return Object.freeze({ ...lease, identity });
        }
    };
    return Object.freeze(host);
}
