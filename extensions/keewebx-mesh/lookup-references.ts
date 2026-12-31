import { check, decode, encode, hex, isDigest, nonce } from '@keewebx/crypto';

interface Snapshot {
    readonly issuer: string;
    readonly vaultId: string;
    readonly audience: string;
    readonly decision: string;
    readonly head?: string;
}

/** The signed vault decision is random and shared by authorized copies only.
 * The encrypted baseline identifies an exact saved version without reading fields.
 * Nothing here depends on a password, a local filename or an entry timestamp. */
async function scope(snapshot: Snapshot, queryId: string) {
    const { issuer, vaultId, audience, decision, head } = snapshot;
    check([vaultId, audience, decision, queryId].every(isDigest) && !!issuer &&
        (head === undefined || isDigest(head)), 'Invalid lookup scope');
    const key = await crypto.subtle.importKey('raw', decode(decision, 32),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return async function ref(kind: string, ...parts: string[]) {
        const data = encode('kwx/connect/lookup-ref/1', kind, issuer, vaultId, audience, queryId, ...parts);
        return hex(await crypto.subtle.sign('HMAC', key, data));
    };
}

export async function lookupReferences(snapshot: Snapshot, queryId: string, entryId: string) {
    check(!!entryId, 'Invalid entry');
    const ref = await scope(snapshot, queryId);
    const [vaultRef, entryRef, versionRef] = await Promise.all([
        ref('vault'), ref('entry', entryId), snapshot.head ? ref('version', entryId, snapshot.head) : nonce()
    ]);
    return Object.freeze({ vaultRef, entryRef, versionRef });
}

/** Only query-local markers leave this provider. Never send the revision log or deleted UUIDs. */
export async function lookupVersion(snapshot: Snapshot, queryId: string,
    history: { ancestors: readonly string[]; complete: boolean; superseded?: boolean }) {
    const ref = await scope(snapshot, queryId);
    const vaultRef = await ref('vault');
    if (!snapshot.head) return Object.freeze({
        vaultRef, head: null, ancestors: Object.freeze([]), complete: false, superseded: false
    });
    const head = await ref('snapshot', snapshot.head);
    const ancestors = await Promise.all(history.ancestors.map(hash => ref('snapshot', hash)));
    return Object.freeze({ vaultRef, head, ancestors: Object.freeze(ancestors), complete: history.complete,
        superseded: history.superseded === true });
}
