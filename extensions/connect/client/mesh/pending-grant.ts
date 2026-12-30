import type { ConnectProfile, FillGrant } from '@keewebx/connect-sdk/mesh/client';

// This channel is confined to the dedicated trusted companion origin. Only the
// signed, short-lived scope can cross it. The private key stays in IndexedDB.
const channelName = (profile: ConnectProfile) => 'connect/one/' + profile.link.admission;

export class PendingGrant {
    private readonly channel: BroadcastChannel;
    private readonly timer: ReturnType<typeof setTimeout>;

    constructor(profile: ConnectProfile, grant: FillGrant, private readonly report: (status: string) => void) {
        if (profile.link.networkId !== grant.networkId || profile.link.ownerKey !== grant.ownerKey ||
            !Number.isSafeInteger(grant.issued) || !Number.isSafeInteger(grant.expires) ||
            grant.expires - grant.issued > 120_000 || profile.link.clientKey !== grant.clientKey || profile.link.admission !== grant.admission ||
            grant.issued > Date.now() || grant.expires <= Date.now()) throw Error('Invalid authorization');
        this.channel = new BroadcastChannel(channelName(profile));
        this.timer = setTimeout(() => {
            this.close();
            report('Authorization expired');
        }, grant.expires - Date.now());
        this.channel.onmessage = event => {
            const { id } = event.data ?? {};
            if (typeof id !== 'string' || id.length !== 36 || Object.keys(event.data).length !== 1 ||
                Date.now() < grant.issued || Date.now() >= grant.expires) return;
            // Retire before a concurrent popup can claim the same grant.
            this.channel.onmessage = null;
            this.channel.postMessage({ id, grant });
            this.close();
            report('Request sent for approval');
        };
    }

    close() {
        clearTimeout(this.timer);
        this.channel.onmessage = null;
        this.channel.close();
    }
}

export function takeGrant(profile: ConnectProfile, signal: AbortSignal): Promise<FillGrant> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const id = crypto.randomUUID();
        const channel = new BroadcastChannel(channelName(profile));
        function finish(grant?: FillGrant) {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            channel.close();
            if (grant && !signal.aborted) resolve(grant);
            else reject(Error('No pending authorization'));
        }
        const stop = () => finish();
        const timer = setTimeout(stop, 3500);
        signal.addEventListener('abort', stop, { once: true });
        channel.onmessage = event => {
            if (event.data?.id === id && event.data.grant) finish(event.data.grant);
        };
        channel.postMessage({ id });
    });
}
