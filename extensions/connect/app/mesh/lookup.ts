import type { MatchMetadata, QueryRequest, VaultVersion } from '@keewebx/connect-sdk/mesh/query';
import { maxMatches, serveLookup, type LookupProviderOptions, type QueryCandidate } from '@keewebx/connect-sdk/mesh/query-provider';
import { allowVaultSearch, maxLookupVaults } from './lookup-budget';

type References = Pick<MatchMetadata, 'vaultRef' | 'entryRef' | 'versionRef'>;

interface LookupLease<Vault> extends Pick<LookupProviderOptions, 'identity' | 'link'> {
    readonly files: readonly Vault[];
    references?(file: Vault, queryId: string, entryId: string): Promise<References | undefined>;
    version?(file: Vault, queryId: string): Promise<VaultVersion>;
    readonly signal: AbortSignal;
    current(): boolean;
    verify(): Promise<void>;
}

export interface LookupHost<Vault> extends Pick<LookupProviderOptions, 'network' | 'transport'> {
    lookup(admission: string, signal: AbortSignal): Promise<LookupLease<Vault>>;
}

/** Wait for a local access change instead of polling a fill-only grant. */
export class LookupInactive extends Error {}

/** Only the trusted App supplies a source. A browser cannot name a file, peer key or grant. */
export interface LookupContext {
    readonly clientKey: string;
    readonly remaining: number;
    /** Reserve a slot before deriving per-entry references in parallel. */
    reserve?(): void;
    references?(entryId: string): Promise<References | undefined>;
    current(): boolean;
}

type FindInVault<Vault> = (file: Vault, request: QueryRequest, signal: AbortSignal,
    context: LookupContext) => Promise<readonly QueryCandidate[]>;

const parallelVaults = 4;

/** Results keep the lease order. A single failure invalidates all rows and
 * stops sibling reads, including any queued work for the next vault. */
async function mapVaults<Vault, T>(files: readonly Vault[], current: () => boolean, stop: AbortController,
    read: (file: Vault) => Promise<T>) {
    const results = new Array<T>(files.length);
    let next = 0;
    async function worker() {
        try {
            while (next < files.length) {
                if (!current()) throw Error('Inactive lookup');
                const index = next++;
                const result = await read(files[index]);
                if (!current()) throw Error('Inactive lookup');
                results[index] = result;
            }
        } catch (error) {
            stop.abort();
            throw error;
        }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, parallelVaults) }, worker));
    return results;
}

/** Serve a single browser using the exact set of vaults authorized when the session opened. */
export async function serveAppLookup<Vault>(host: LookupHost<Vault>, admission: string, cancel: AbortSignal,
    find: FindInVault<Vault>, reminders?: LookupProviderOptions['reminders'],
    ready?: (signal: AbortSignal, current: () => boolean) => void) {
    const stop = new AbortController();
    try {
        let lease: LookupLease<Vault>;
        try {
            lease = await host.lookup(admission, AbortSignal.any([stop.signal, cancel]));
        } catch { throw new LookupInactive(); }
        const active = AbortSignal.any([stop.signal, cancel, lease.signal]);
        if (active.aborted || !lease.files.length || lease.files.length > maxLookupVaults || !lease.current()) {
            throw new LookupInactive();
        }
        const files = lease.files.slice();
        const { clientKey } = lease.link;
        // Keep the transport's cancellation in force for subsequent version
        // reads too, including checks while an approval is being dispatched.
        let session = active;
        const current = () => !active.aborted && !session.aborted && lease.current();
        ready?.(active, current);
        await serveLookup({
            network: host.network, transport: host.transport, identity: lease.identity, link: lease.link, reminders,
            adapter: {
                signal: active, origin: lease.link.origin,
                current, allowsMetadata: current, verify: () => lease.verify(),
                // A newer scoped search can have no eligible rows after a deletion or URL edit.
                versions: lease.version && (request =>
                    mapVaults(files, current, stop, file => lease.version!(file, request.queryId))),
                async find(request, signal) {
                    // Only a verified query spends a slot. Opening the listener and
                    // revalidating a selected row do not start another vault search.
                    if (!allowVaultSearch(clientKey, files.length)) throw Error('Lookup unavailable');
                    session = signal;
                    let remaining = maxMatches;
                    const matches = await mapVaults(files, current, stop, async file => {
                        let reserved = 0;
                        function reserve(count: number) {
                            if (count > remaining) throw Error('Too many matches');
                            remaining -= count;
                            reserved += count;
                        }
                        const rows = await find(file, request, signal, {
                            clientKey, current, remaining, reserve: () => reserve(1),
                            references: lease.references?.bind(lease, file, request.queryId)
                        });
                        // Also enforce the aggregate cap for adapters without early reservations.
                        if (rows.length > reserved) reserve(rows.length - reserved);
                        return rows;
                    });
                    return matches.flat();
                }
            }
        });
    } finally { stop.abort(); }
}
