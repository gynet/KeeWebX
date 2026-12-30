import { serveUnlockedMember } from '../../extensions/connect/app/mesh/member';
import { approvalRoute, receiveMemberGrant } from '../../shared/connect/src/mesh/provider';
import { generateIdentity, identity } from '../../shared/crypto/src';
import { vaultMembership } from '../../shared/mesh/src/membership';
import { receiveRoster } from '../../shared/mesh/src/roster-delivery';
import type { LabPins, MemberSetup } from './delegation-lab';
import { openMesh } from './dependency';
import { button, channel, confirmFill, fixture, status } from './endpoint';
import { editDemoVault, openDemoVault } from './vault';

declare const __CONNECT_LAB_LOGIN__: string;
const origin = __CONNECT_LAB_LOGIN__;

async function start() {
    if (location.hostname !== 'member.keewebx.test' || window.top !== window) throw Error('Member origin required');
    const lifetime = new AbortController();
    const { signal } = lifetime;
    window.addEventListener('pagehide', () => lifetime.abort(), { once: true });
    const local = await identity(await generateIdentity());
    const { networkId, ownerKey, vaultId, vaultOwnerKey, memberSecret } =
        await fixture<LabPins & { memberSecret: string }>('pins', {}, signal);
    const access = vaultMembership(vaultId, vaultOwnerKey, null);
    const setup = await fixture<MemberSetup>('member', { networkId, member: await access.prove(local) }, signal);
    const owner = { networkId, ownerKey, key: ownerKey, secret: memberSecret, roster: true } as const;
    const directory = await receiveRoster(owner, local.publicKey, owner, [owner], undefined, setup.roster);
    const node = directory?.devices.find(device => device.kind === 'headless');
    if (!directory || directory.removed || !node) throw Error('Missing node');
    const pin = { networkId, ownerKey, vaultId, rosterSignature: directory.roster.signature, nodeKey: node.key };
    const membership = await access.accept(setup.membership);
    const mesh = await openMesh(signal, async () => directory.roster.members.some(peer => peer.key === local.publicKey));
    let db: Awaited<ReturnType<typeof openDemoVault>> | undefined = await openDemoVault(origin);
    const current = () => !signal.aborted && !!db;
    const active = { ...channel, identity: local, signal, current };

    function stop(message: string) {
        db = undefined;
        lifetime.abort();
        for (const control of document.querySelectorAll('button')) control.disabled = true;
        status(message);
    }
    button('lock').onclick = () => stop('Locked');
    button('edit').onclick = () => { if (db) editDemoVault(db); };
    button('revoke').onclick = () => stop('Revoked');
    button('receive').onclick = async event => {
        if (!event.isTrusted || !current() || button('receive').disabled) return;
        button('receive').disabled = true;
        status('Waiting for grant');
        try {
            const grant = await receiveMemberGrant(active, pin, memberSecret, origin,
                scope => !directory.roster.members.some(peer => peer.key === scope.clientKey));
            const route = await approvalRoute(channel.network, grant, node.secret);
            signal.throwIfAborted();
            status('Listening');
            await serveUnlockedMember({ ...active, route, peerKey: node.key }, grant, origin, {
                ...pin, mesh: mesh.access, vaultOwnerKey, membership, database: () => db,
                authorized: scope => current() && scope.id === grant.id,
                async verifyAccess() {
                    signal.throwIfAborted();
                    const verify = (await access.accept(setup.membership)).guard(local.publicKey);
                    verify('read');
                    verify('forward');
                },
                confirm: confirmFill
            });
            if (current()) status('Request complete');
        } catch {
            if (current()) status('Request ended');
        }
    };
    button('receive').disabled = false;
    status('Member ready');
}

start().catch(() => status('Member unavailable'));
