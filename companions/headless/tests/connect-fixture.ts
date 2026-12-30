import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateIdentity, identity, nonce } from '@keewebx/crypto';
import { publishRoster, receiveRoster, rosterMessage, type RosterPeer } from '@keewebx/mesh';
import { openProfile } from '../src/profile';

/** A disposable Headless pairing and a browser introduced by the Network Owner. */
export async function createConnectFixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'headless-connect-'));
    const close = () => rmSync(root, { recursive: true, force: true });
    try {
        const issuer = await identity(await generateIdentity());
        const approver = await identity(await generateIdentity());
        const profile = await openProfile(join(root, 'profile'), true);
        const { local } = profile;
        const pin = { networkId: nonce(), ownerKey: issuer.publicKey, roster: true } as const;
        await profile.save({ ...pin, key: issuer.publicKey, secret: nonce() }, () => true);
        const [{ peer, current, remove }] = await profile.pairedDevices();
        const owner: RosterPeer = peer;
        const node = { ...pin, key: local.publicKey, secret: owner.secret, admission: nonce(), kind: 'headless' } as const;
        const browser = { ...pin, key: approver.publicKey, secret: nonce(), admission: nonce(), kind: 'mobile' } as const;
        const published = await publishRoster(issuer, pin.networkId, 1, [node, browser]);
        // Only the owner pairing is persisted. The node learns the browser's
        // separate rendezvous secret through the authenticated roster update.
        const installed = await receiveRoster(pin, node.key, owner, [owner], undefined, rosterMessage(published, node));
        const member = installed?.devices.find(device => device.key === browser.key);
        if (!installed || !member || member.kind !== 'mobile') throw Error('Missing browser introduction');
        const browserOwner = { ...pin, key: issuer.publicKey, secret: browser.secret };
        const admitted = await receiveRoster(pin, browser.key, browserOwner, [browserOwner], undefined,
            rosterMessage(published, browser));
        const memberNode = admitted?.devices.find(device => device.key === node.key);
        if (!memberNode || memberNode.secret !== member.secret) throw Error('Missing reciprocal node introduction');
        return { local, owner, issuer, browser, browserOwner, memberNode, roster: installed.roster, node, member, approver, current,
            close, [Symbol.dispose]: close, unpair: remove };
    } catch (error) {
        close();
        throw error;
    }
}
