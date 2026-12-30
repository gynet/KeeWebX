import { companion, pinned } from '../../extensions/connect/client/mesh/handoff';
import { mountClient } from '../../extensions/connect/client/mesh/session';
import { trystero } from '../../shared/p2p/src/browser/trystero';
import { defaultDiscoveryRelays } from '../../shared/p2p/src/transport';

// Keep both pages inert if a host serves the wrong document or rewrites the
// request URL. Only the dedicated login popup may retain its opener.
const joining = document.body.dataset.page === 'join';
const status = document.querySelector('output')!;
if (!pinned || !isSecureContext || window.top !== window ||
    location.href !== companion + (joining ? '/join' : '/')) {
    status.textContent = 'Open the official Beta companion at the exact address.';
} else if (joining && window.opener) {
    status.textContent = 'Open the pairing page in a separate tab.';
} else if (!joining && !window.opener) {
    status.textContent = 'Start the request on the test login page.';
} else {
    mountClient({
        transport: trystero,
        network: {
            relays: defaultDiscoveryRelays(),
            stun: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']
        }
    });
    for (const field of document.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>('button, textarea')) {
        field.disabled = false;
    }
}
