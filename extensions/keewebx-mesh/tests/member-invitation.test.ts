import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { parseInvitation } from '@keewebx/p2p/pairing';
import { invitationImage } from '@keewebx/p2p/qr';
import { me } from '../../../shared/p2p/tests/link';
import { readInvitation } from '../invitation';
import { maxDeviceInvitationBytes, parseDeviceInvitation } from '../member-invitation';

test('browser invites, Headless and legacy direct codes still use their existing parser', () => {
    const expiry = Date.now() + 60_000;
    for (const metadata of [[], ['browser', nonce()], ['headless', null]]) {
        const text = JSON.stringify([metadata.length ? 'kwx3' : 'kwx2', expiry, nonce(), nonce(), ...metadata]);
        expect(parseDeviceInvitation(text)).toEqual(parseInvitation(text));
    }
});

test('a member invitation fits the QR and file readers without becoming a direct invitation', async () => {
    const expiry = Date.now() + 60_000;
    const networkId = nonce(), ownerKey = (await me()).publicKey;
    const invitation = JSON.stringify(['kwx2', expiry, nonce(), nonce()]);
    const text = JSON.stringify(['kwxm1', networkId, ownerKey, expiry, invitation]);
    const file = new File([text], 'invite.kwx-pair');
    expect(file.size).toBeLessThanOrEqual(maxDeviceInvitationBytes);
    expect(invitationImage(text)).toStartWith('data:image/');
    expect(() => parseInvitation(text)).toThrow();
    expect(parseDeviceInvitation(await readInvitation(file, () => true))).toEqual({
        version: 'kwxm1', role: 'browser', networkId, ownerKey, expiry, invitation
    });
});

test('member invitations reject incompatible versions, invalid targets and inconsistent deadlines', async () => {
    const expiry = Date.now() + 60_000;
    const networkId = nonce(), owner = (await me()).publicKey;
    const wrap = (deadline: number, code = JSON.stringify(['kwx2', deadline, nonce(), nonce()])) =>
        JSON.stringify(['kwxm1', networkId, owner, deadline, code]);
    const text = wrap(expiry);
    for (const bad of [
        text.replace('kwxm1', 'kwxm2'), text.replace(networkId, ''), text.replace(owner, nonce()),
        text.replace(String(expiry), String(expiry + 1)), text + ' '.repeat(maxDeviceInvitationBytes),
        JSON.stringify([...JSON.parse(text), 'extra']), wrap(expiry, text),
        wrap(expiry, JSON.stringify(['kwx3', expiry, nonce(), nonce(), 'browser', networkId])),
        wrap(expiry, JSON.stringify(['kwx3', expiry, nonce(), nonce(), 'headless', null]))
    ]) expect(() => parseDeviceInvitation(bad)).toThrow();
    expect(() => parseDeviceInvitation(wrap(Date.now() - 1))).toThrow('expired');
    expect(() => parseDeviceInvitation(wrap(Date.now() + 660_000))).toThrow('expired');
});
