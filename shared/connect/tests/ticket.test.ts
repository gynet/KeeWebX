import { expect, test } from 'bun:test';
import { nonce } from '@keewebx/crypto';
import { maxQueryMs, toSealed, validateSealed, validateTicket } from '../src/mesh/ticket';

function sample() {
    const key = () => '04' + nonce() + nonce();
    return {
        networkId: nonce(), ownerKey: key(), nodeKey: key(), clientKey: key(), admission: nonce(),
        sourceId: nonce(), head: nonce(), id: nonce(), routeSeed: nonce(), issued: 1, expires: maxQueryMs + 1,
        ciphertext: nonce()
    };
}

test('sealed query omits vault and roster metadata and rejects unexpected fields', async () => {
    const ticket = sample();
    const response = await toSealed(ticket);
    expect(Object.keys(response).sort()).toEqual(['binding', 'ciphertext', 'expires', 'id', 'issued']);
    validateSealed(response);
    for (const extra of ['head', 'origin', 'secret', 'password', 'vault', 'backup', 'list']) {
        expect(() => validateSealed({ ...response, [extra]: 'unexpected' })).toThrow();
        expect(() => validateTicket({ ...ticket, [extra === 'head' ? 'heads' : extra]: 'unexpected' })).toThrow();
    }
});

test('query grants require separate identities, a bounded lifetime and canonical encodings', () => {
    const ticket = sample();
    for (const patch of [{ expires: ticket.issued }, { expires: ticket.expires + 1 }, { issued: NaN },
        { issued: 0 }, { expires: 1.5 }, { ciphertext: '00' }, { ciphertext: 'ff'.repeat(70000) },
        { admission: '' }, { routeSeed: 'not hex' }, { ownerKey: ticket.clientKey },
        { clientKey: ticket.nodeKey }, { nodeKey: ticket.ownerKey }]) {
        expect(() => validateTicket({ ...ticket, ...patch })).toThrow();
    }
});
