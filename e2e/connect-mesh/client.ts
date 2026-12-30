import { startCompanion } from '../../extensions/connect/client/mesh/companion';
import { companion, login } from '../../extensions/connect/client/mesh/handoff';
import { loadProfile, saveProfile } from '../../extensions/connect/client/mesh/profile-store';
import { joinConnect, openConnectClient } from '../../shared/connect/src/mesh/client';
import { button, channel, comparison, invitation, status } from './endpoint';

if (location.href === companion + '/join' && window.top === window && !window.opener) {
    const lifetime = new AbortController();
    window.addEventListener('pagehide', () => lifetime.abort(), { once: true });
    button('join').onclick = async event => {
        if (!event.isTrusted || button('join').disabled) return;
        button('join').disabled = true;
        const text = invitation.value.trim();
        invitation.value = '';
        status('Pairing');
        try {
            const profile = await joinConnect({
                ...channel, invitation: text, origin: login, signal: lifetime.signal, confirm: comparison
            });
            await saveProfile(profile);
            status('Paired');
        } catch {
            status('Pairing ended');
            button('join').disabled = false;
        }
    };
} else {
    startCompanion(async (origin, signal) =>
        openConnectClient(channel, await loadProfile(origin), origin, signal), status);
}
