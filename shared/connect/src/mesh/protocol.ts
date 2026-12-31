import { check, isDigest } from '@keewebx/crypto';

export const protocol = 'connect.fill.v2';

// The P2P transcript already binds the room, fresh challenges, keys and actual
// channel bindings. Also pin the intended operation and direction of the grant.
export function fillScope(client: string, provider: string): string {
    return [protocol, client, provider].join('/');
}

export function isMeshFillOrigin(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 512) return false;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.origin === value && !url.hostname.endsWith('.');
    } catch { return false; }
}

export interface MeshFillValues {
    readonly username: string;
    readonly password: string;
}

export function values(input: MeshFillValues): MeshFillValues {
    const keys = input && Reflect.ownKeys(input);
    check(keys && keys.length === 2 && keys.includes('username') && keys.includes('password'), 'invalid fields');
    const { username, password } = input;
    check(typeof username === 'string' && username.length <= 2048 && typeof password === 'string' &&
        password.length > 0 && password.length <= 8192, 'invalid values');
    return { username, password };
}

export type Operation = 'request' | 'fill' | 'denied' | 'ping' | 'pong' | 'ack' | 'done';

export function readHeader(fields: string[]) {
    const [version, operation, id] = fields;
    check(version === protocol && fields.length === 3 && isDigest(id), 'invalid header');
    check(operation === 'request' || operation === 'fill' || operation === 'denied' ||
        operation === 'ping' || operation === 'pong' ||
        operation === 'ack' || operation === 'done', 'invalid operation');
    return { operation, id } as const;
}

// Avoid credential strings in control frames. Only the confidential channel
// receives the body, covered by the session's signature and sequence number.
export function encodeBody(fields: string[]): ArrayBuffer {
    return new TextEncoder().encode(JSON.stringify(fields)).buffer;
}

export function readBody(bytes: ArrayBuffer | undefined, count: 1 | 3): string[] {
    check(bytes && bytes.byteLength <= (count === 1 ? 1024 : 65536), 'invalid body');
    const raw = new Uint8Array(bytes);
    try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
        const parsed: unknown = JSON.parse(text);
        check(Array.isArray(parsed) && parsed.length === count && parsed.every(v => typeof v === 'string') &&
            JSON.stringify(parsed) === text, 'invalid body');
        return parsed;
    } finally {
        raw.fill(0);
    }
}
