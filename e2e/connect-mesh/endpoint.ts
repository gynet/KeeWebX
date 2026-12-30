import { generateIdentity, identity } from '../../shared/crypto/src';
import { trystero } from '../../shared/p2p/src/browser/trystero';

// Two isolated disposable lab peers. Only public keys go to the loopback
// fixture, which stands in for out-of-band enrollment. Never join a real mesh.
export async function provision(signal: AbortSignal) {
    const me = await identity(await generateIdentity());
    const response = await fetch('/enroll', {
        method: 'POST', body: me.publicKey, signal, headers: { 'Content-Type': 'application/octet-stream' }
    });
    if (!response.ok) throw Error('Lab enrollment failed');
    const { peerKey, room, secret } = await response.json();
    return {
        identity: me, peerKey, signal, current: () => !signal.aborted, transport: trystero,
        route: { room, secret, relays: ['wss://' + location.host + '/relay'], stun: [] }
    };
}

export function status(text: string) {
    document.querySelector('output')!.textContent = text;
}
