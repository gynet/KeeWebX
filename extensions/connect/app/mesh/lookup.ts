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
    references?(entryId: string): Promise<References | undefined>;
    current(): boolean;
}

type FindInVault<Vault> = (file: Vault, request: QueryRequest, signal: AbortSignal,
    context: LookupContext) => Promise<readonly QueryCandidate[]>;

/** Serve a single browser using the exact set of vaults authorized when the session opened. */
export async function serveAppLookup<Vault>(host: LookupHost<Vault>, admission: string, cancel: AbortSignal,
    find: FindInVault<Vault>) {
    const stop = new AbortController();
    try {
        let lease: LookupLease<Vault>;
        try {
            lease = await host.lookup(admission, AbortSignal.any([stop.signal, cancel]));
        } catch { throw new LookupInactive(); }
        if (cancel.aborted || !lease.files.length || lease.files.length > maxLookupVaults || !lease.current()) {
            throw new LookupInactive();
        }
        const files = lease.files.slice();
        const { clientKey } = lease.link;
        await serveLookup({
            network: host.network, transport: host.transport, identity: lease.identity, link: lease.link,
            adapter: {
                signal: lease.signal, origin: lease.link.origin,
                current: lease.current, allowsMetadata: lease.current, verify: lease.verify,
                // A newer scoped search can have no eligible rows after a deletion or URL edit.
                versions: lease.version && (async request => {
                    const versions: VaultVersion[] = [];
                    for (const file of files) {
                        if (!lease.current()) throw Error('Inactive lookup');
                        versions.push(await lease.version!(file, request.queryId));
                    }
                    return versions;
                }),
                async find(request, signal) {
                    // Only a verified query spends a slot. Opening the listener and
                    // revalidating a selected row do not start another vault search.
                    if (!allowVaultSearch(clientKey, files.length)) throw Error('Lookup unavailable');
                    const matches: QueryCandidate[] = [];
                    for (const file of files) {
                        signal.throwIfAborted();
                        if (!lease.current()) throw Error('Inactive lookup');
                        const remaining = maxMatches - matches.length;
                        const rows = await find(file, request, signal, {
                            clientKey, current: lease.current, remaining,
                            references: lease.references?.bind(lease, file, request.queryId)
                        });
                        if (rows.length > remaining) throw Error('Too many matches');
                        matches.push(...rows);
                    }
                    return matches;
                }
            }
        });
    } finally { stop.abort(); }
}
