import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { joinDeviceNetwork, readDeviceNetwork } from '../../shared/mesh/src/device-network';
import { vaultMembership } from '../../shared/mesh/src/membership';
import { publishRoster, rosterMessage } from '../../shared/mesh/src/roster-delivery';
import type { DelegationLab, LabProof } from './delegation-lab';
import { fixture, status } from './endpoint';

// The two authorities use independent keys even on this single Owner page.
export async function openDelegatingOwner(signal: AbortSignal) {
    const owner = await identity(await generateIdentity());
    const vaultOwner = await identity(await generateIdentity());
    const networkId = nonce(), vaultId = nonce(), ownerKey = owner.publicKey;
    const network = joinDeviceNetwork(readDeviceNetwork(undefined), networkId, ownerKey, 'owner');
    const { node: nodeProof, nodeSecret, memberSecret } = await fixture<Awaited<ReturnType<DelegationLab['ownerPair']>>>(
        'start', { networkId, ownerKey, vaultId, vaultOwnerKey: vaultOwner.publicKey }, signal);
    status('Vault unlocked');
    const proof = await fixture<LabProof>('proof', { networkId }, signal);
    const pin = { ownerKey, networkId, roster: true } as const;
    const node = { ...pin, secret: nodeSecret, key: nodeProof.deviceId, admission: nonce(), kind: 'headless' } as const;
    const member = { ...pin, secret: memberSecret, key: proof.deviceId, admission: nonce(), kind: 'mobile' } as const;
    const published = await publishRoster(owner, networkId, 1, [node, member]);
    const membership = await vaultMembership(vaultId, vaultOwner.publicKey, null).issue(vaultOwner, [
        { ...nodeProof, capabilities: ['storage-only'] }, { ...proof, capabilities: ['read', 'forward'] }
    ]);
    await fixture('roster', {
        networkId, node: rosterMessage(published, node), member: rosterMessage(published, member), membership: membership.list
    }, signal);
    const verify = () => {
        signal.throwIfAborted();
        const allow = membership.guard(member.key);
        allow('read');
        allow('forward');
    };
    return {
        identity: owner,
        directory: () => ({ network, devices: published.roster.members }),
        async verifyDirectory() { verify(); },
        policy: {
            target: { nodeKey: node.key, memberKey: member.key, rosterSignature: published.roster.signature, vaultId },
            nodeSecret, memberSecret, ttlMs: 120_000,
            authorized() { verify(); return true; }
        }
    };
}
