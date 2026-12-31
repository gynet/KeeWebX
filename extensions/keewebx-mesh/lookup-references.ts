import { check, decode, encode, hex, isDigest } from '@keewebx/crypto';

interface Snapshot {
    readonly issuer: string;
    readonly vaultId: string;
    readonly audience: string;
    readonly decision: string;
    readonly head: string;
}

/** The signed vault decision is random and shared by authorized copies only.
 * The encrypted baseline identifies an exact saved version without reading fields.
 * Nothing here depends on a password, a local filename or an entry timestamp. */
export async function lookupReferences(snapshot: Snapshot, queryId: string, entryId: string) {
    const { issuer, vaultId, audience, decision, head } = snapshot;
    check([vaultId, audience, decision, head, queryId].every(isDigest) && !!issuer && !!entryId, 'Invalid lookup scope');
    const key = await crypto.subtle.importKey('raw', decode(decision, 32),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    async function ref(kind: string, ...parts: string[]) {
        const data = encode('kwx/connect/lookup-ref/1', kind, issuer, vaultId, audience, queryId, ...parts);
        return hex(await crypto.subtle.sign('HMAC', key, data));
    }
    const [vaultRef, entryRef, versionRef] = await Promise.all([
        ref('vault'), ref('entry', entryId), ref('version', entryId, head)
    ]);
    return Object.freeze({ vaultRef, entryRef, versionRef });
}
