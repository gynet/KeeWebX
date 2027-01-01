import { encode, hash, isDigest } from '@keewebx/crypto';
import { route } from '@keewebx/p2p/pairing';
import type { Network } from '@keewebx/p2p/transport';
import type { ConnectLink } from './pair';
import { queryProtocol, readQueryMessage, requireQuery, type QueryMessage } from './query-contract';

/** Both peers use a checked link. Only the browser derives the scoped secret for a non-owner provider. */
export async function lookupChannel(link: ConnectLink, provider: string, network: Network) {
    const { networkId, ownerKey, clientKey, admission, origin, secret } = link;
    const purpose = JSON.stringify([queryProtocol, networkId, ownerKey, clientKey, provider, admission, origin]);
    const seed = await hash(encode('kwx/connect-lookup-route/1', purpose, secret).buffer);
    return { purpose, route: await route(seed, network, 'pair') };
}

type Operation = QueryMessage['kind'] | 'ready' | 'ack' | 'done';
export const header = (op: Operation, id: string) => [queryProtocol, op, id];
export const pack = (value: QueryMessage, reminder?: unknown) =>
    new TextEncoder().encode(JSON.stringify(reminder === undefined ? value : [value, reminder])).buffer;

export function unpack(fields: string[], bytes?: ArrayBuffer) {
    try {
        const [protocol, op, id] = fields;
        requireQuery(fields.length === 3 && protocol === queryProtocol && isDigest(id));
        if (op === 'ready' || op === 'ack' || op === 'done') {
            requireQuery(!bytes);
            return { protocol, op, id } as const;
        }
        // Account for 32 metadata rows, including JSON-escaped UTF-16 code units.
        requireQuery(bytes && bytes.byteLength <= (op === 'matches' ? 640 * 1024 : 65536));
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const value = JSON.parse(text);
        requireQuery(JSON.stringify(value) === text);
        const wrapped = Array.isArray(value);
        if (wrapped) requireQuery(value.length === 2 && (op === 'query' || op === 'matches') &&
            JSON.stringify(value[1]).length <= 4096);
        const body = readQueryMessage(wrapped ? value[0] : value);
        requireQuery(op === body.kind && id === ('requestId' in body ? body.requestId : body.queryId));
        return { protocol, op, id, body, reminder: wrapped ? value[1] as unknown : undefined } as const;
    } finally {
        if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
    }
}
