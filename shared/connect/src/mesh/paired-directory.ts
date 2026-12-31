import { checkedLink } from './pair';
import type { ClientNetwork, ConnectProfile } from './profile';
import { providerKeys, receiveDirectDirectory } from './query-channel';
import { requireQuery } from './query-contract';

interface Read {
    stop: AbortController;
    result: Promise<readonly string[]>;
    responding: boolean;
}

/** One pairing, one directory exchange. A Find click can join the initial
 * read without opening another room for the same two identities. */
export class PairedDirectory {
    private readonly owner: readonly string[];
    private verified?: readonly string[];
    private pending?: Read;

    constructor(private readonly channel: ClientNetwork, private readonly profile: ConnectProfile,
        previous?: readonly string[], private readonly changed?: (keys: readonly string[]) => void) {
        const link = checkedLink(profile.link);
        this.owner = Object.freeze([link.ownerKey]);
        if (previous !== undefined) this.verified = Object.freeze(providerKeys(previous, link.clientKey));
    }

    check(profile: ConnectProfile) {
        requireQuery(profile === this.profile, 'forbidden');
    }

    // A paired owner is a possible lookup endpoint, never a vault grant.
    // Even an empty verified list supersedes that initial hint.
    get keys() { return this.verified ?? this.owner; }
    get confirmed() { return this.verified !== undefined; }
    get responding() { return this.pending?.responding === true; }

    private start() {
        const stop = new AbortController();
        const read: Read = {
            stop, responding: false,
            result: receiveDirectDirectory(this.channel, this.profile, stop.signal,
                () => { read.responding = true; }).then(keys => {
                stop.signal.throwIfAborted();
                this.verified = Object.freeze(keys);
                this.changed?.(this.verified);
                return this.verified;
            }).finally(() => {
                if (this.pending === read) this.pending = undefined;
            })
        };
        this.pending = read;
        return read;
    }

    async refresh(signal: AbortSignal) {
        signal.throwIfAborted();
        const read = this.pending && !this.pending.stop.signal.aborted ? this.pending : this.start();
        // The page and picker share one exchange. Never change the list
        // after stopping a scan or starting a new one.
        const cancel = () => read.stop.abort();
        signal.addEventListener('abort', cancel, { once: true });
        try { return await read.result; }
        finally { signal.removeEventListener('abort', cancel); }
    }
}
