import type { MeshFillApproval, MeshFillRequest, MeshFillValues } from '@keewebx/connect-sdk/mesh/provider';

/** A pin, not a vault handle. The host changes revision on *any* relevant edit. */
export interface EntryPin {
    readonly id: string;
    readonly origin: string;
    readonly revision: string;
    readonly account: string;
}

export interface ApprovalHost {
    /** Monotonic across lock/unlock, grant changes and client disconnect. */
    epoch(): number;
    permits(peerKey: string, origin: string): boolean;
    /** Exact-origin metadata only. No match or ambiguous match means no selection. */
    select(origin: string): EntryPin | undefined;
    confirm(request: MeshFillRequest, entry: EntryPin, signal: AbortSignal): Promise<boolean>;
    read(pin: EntryPin): MeshFillValues;
}

/** Host-side checks remain authoritative even if the client skips its own UI. */
export class AppFillApproval {
    constructor(private readonly host: ApprovalHost) {}

    async decide(request: MeshFillRequest, signal: AbortSignal): Promise<MeshFillApproval | null> {
        const { host } = this;
        const { peerKey, origin } = request;
        const epoch = host.epoch();
        const permitted = () => !signal.aborted && epoch === host.epoch() && host.permits(peerKey, origin);
        if (!permitted()) return null;
        const selected = host.select(origin);
        if (!selected || selected.origin !== origin) return null;
        // Do not retain a mutable model object or hand unrelated fields to the prompt.
        const { id, revision, account } = selected;
        const pin = Object.freeze({ id, revision, account, origin });
        const current = () => {
            if (!permitted()) return false;
            const next = host.select(origin);
            return next?.origin === origin && next.id === id && next.revision === revision && next.account === account;
        };
        if (await host.confirm(request, pin, signal) !== true || !current()) return null;
        let used = false;
        return {
            current,
            read() {
                if (used || !current()) throw Error('Approval expired');
                used = true;
                const { username, password } = host.read(pin);
                if (!current() || username !== pin.account) throw Error('Entry changed');
                return { username, password };
            }
        };
    }
}
