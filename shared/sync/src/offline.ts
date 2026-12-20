import { check, encode, hash, isDigest, verify, type Identity } from '@keewebx/crypto';
import { maxBytes as maxSnapshotBytes } from '@keewebx/p2p/transport';
import { validName } from './catalog';

/** One vault snapshot, forwarded by one Headless node to one recipient.
 * The vault owner can be different from the owner of the Mesh. */
export interface OfflineGrant {
    networkId: string;
    roster: string;
    owner: string;
    node: string;
    recipient: string;
    sourceId: string;
    id: string;
    name: string;
    head: string;
    signature: string;
    /** Opt-in to sharing member edits. Omit for snapshot-only readers. */
    edits?: string;
}

type Body = Omit<OfflineGrant, 'signature' | 'edits'>;
const inputFields = ['networkId', 'roster', 'node', 'recipient', 'sourceId', 'id', 'name', 'head'] as const;
const grantFields = [...inputFields, 'owner', 'signature'] as const;
const validSignature = (value: string) => typeof value === 'string' && /^[0-9a-f]{128}$/.test(value);
const validKey = (value: string) => typeof value === 'string' && /^04[0-9a-f]{128}$/.test(value);

// Copy only the exact, own data fields before any asynchronous operation.
// Never forward extra properties, nested grants or serialization hooks.
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, string> {
    check(value && typeof value === 'object' && !Array.isArray(value) &&
        Reflect.ownKeys(value).length === keys.length, 'offline grant fields');
    const copy = {} as Record<K, string>;
    for (const key of keys) {
        const field = Object.getOwnPropertyDescriptor(value, key);
        check(field?.enumerable && typeof field.value === 'string', 'offline grant fields');
        copy[key] = field.value;
    }
    return copy;
}

function message({ networkId, roster, owner, node, recipient, sourceId, id, name, head }: Body) {
    check(isDigest(networkId) && validSignature(roster), 'offline grant roster');
    const keys = [owner, node, recipient];
    check(keys.every(validKey) && new Set(keys).size === 3, 'offline grant devices');
    check(isDigest(sourceId) && isDigest(id) && validName(name) && isDigest(head), 'offline grant snapshot');
    return encode('kwx/offline-grant/1', networkId, roster, owner, node, recipient, sourceId, id, name, head);
}

function editAccess(signature: string) {
    return encode('kwx/offline-edits/1', signature);
}

async function verified(body: Body, data: Uint8Array<ArrayBuffer>, signature: string, edits?: string): Promise<OfflineGrant> {
    check(validSignature(signature), 'offline grant signature');
    await verify(body.owner, data, signature);
    if (edits === undefined) return Object.freeze({ ...body, signature });
    check(validSignature(edits), 'offline edits signature');
    await verify(body.owner, editAccess(signature), edits);
    return Object.freeze({ ...body, signature, edits });
}

export async function signOfflineGrant(me: Identity,
    value: Omit<Body, 'owner'>, shareEdits = false): Promise<OfflineGrant> {
    const body = { ...fields(value, inputFields), owner: me.publicKey };
    const data = message(body);
    const signature = await me.sign(data.slice());
    return verified(body, data, signature, shareEdits ? await me.sign(editAccess(signature)) : undefined);
}

/** Authenticate the source only. The caller must match the active roster,
 * local identities, authorized offer and encrypted snapshot independently. */
export async function verifyOfflineGrant(value: unknown): Promise<OfflineGrant> {
    if (value && Object.prototype.hasOwnProperty.call(value, 'edits')) {
        const { signature, edits, ...body } = fields(value, [...grantFields, 'edits'] as const);
        return verified(body, message(body), signature, edits);
    }
    const { signature, ...body } = fields(value, grantFields);
    return verified(body, message(body), signature);
}

export interface MemberEdit {
    readonly base: string;
    readonly head: string;
    readonly signature: string;
}

export interface MemberTip {
    readonly grant: OfflineGrant;
    readonly author?: OfflineGrant;
    readonly edit?: MemberEdit;
}

/** A snapshot grant alone never authorizes publishing a member edit.
 * Both grants must be issued by the same vault owner for the same snapshot.
 * The caller checks the live directory and verifies the downloaded bytes. */
export async function verifyMemberTip(value: unknown): Promise<MemberTip> {
    check(value && typeof value === 'object' && !Array.isArray(value), 'member tip');
    const raw = value as Record<string, unknown>;
    const count = Reflect.ownKeys(raw).length;
    check((count === 1 || count === 3) && Object.prototype.hasOwnProperty.call(raw, 'grant'), 'member tip fields');
    if (count === 1) {
        const grant = await verifyOfflineGrant(raw.grant);
        check(grant.edits, 'member tip access');
        return { grant };
    }
    const edit = Object.freeze(fields(raw.edit, ['base', 'head', 'signature'] as const));
    const [grant, author] = await Promise.all([verifyOfflineGrant(raw.grant), verifyOfflineGrant(raw.author)]);
    check(grant.edits && author.edits && grant.owner === author.owner && grant.node === author.node &&
        grant.networkId === author.networkId && grant.roster === author.roster && grant.sourceId === author.sourceId &&
        grant.head === author.head, 'member tip access');
    check(validSignature(edit.signature), 'member edit signature');
    await verify(author.recipient, editMessage(author, edit.base, edit.head), edit.signature);
    return { grant, author, edit };
}

type MemberRoute = Pick<OfflineGrant, 'networkId' | 'owner' | 'node' | 'recipient' | 'sourceId' | 'id'>;

// A member attests to their own branch, never to a replacement owner snapshot.
// The owner may have published a newer head or roster before the branch is
// collected. Check the currently active grant independently on every transfer.
function editMessage(route: MemberRoute, base: string, head: string) {
    const { networkId, owner, node, recipient, sourceId, id } = route;
    const keys = [owner, node, recipient];
    check(keys.every(validKey) && new Set(keys).size === keys.length, 'member edit devices');
    check([networkId, sourceId, id, base, head].every(isDigest) && head !== base, 'member edit fields');
    return encode('kwx/member-edit/1', networkId, owner, node, recipient, sourceId, id, base, head);
}

function snapshotHead(bytes: ArrayBuffer) {
    check(bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxSnapshotBytes, 'member edit size');
    return hash(bytes);
}

export async function signMemberEdit(me: Identity, grant: OfflineGrant, base: string, bytes: ArrayBuffer): Promise<MemberEdit> {
    const head = await snapshotHead(bytes);
    check(me.publicKey === grant.recipient, 'member edit author');
    const signature = await me.sign(editMessage(grant, base, head));
    return Object.freeze({ base, head, signature });
}

export async function verifyMemberEdit(route: MemberRoute, edit: MemberEdit, bytes: ArrayBuffer): Promise<void> {
    const { base, head, signature } = edit;
    check(validSignature(signature), 'member edit signature');
    const message = editMessage(route, base, head);
    await verify(route.recipient, message, signature);
    check(await snapshotHead(bytes) === head, 'member edit snapshot');
}

const maxBytes = 512 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function encodeOffline(value: unknown): ArrayBuffer {
    let text: string | undefined;
    try { text = JSON.stringify(value); }
    catch { throw Error('offline encoding'); }
    check(text !== undefined, 'offline encoding');
    check(text.length <= maxBytes, 'offline size');
    const bytes = encoder.encode(text);
    check(bytes.byteLength <= maxBytes, 'offline size');
    return bytes.buffer;
}

export function decodeOffline(bytes?: ArrayBuffer): unknown {
    check(bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxBytes, 'offline size');
    // JSON parser exceptions can include private fragments from the frame.
    try { return JSON.parse(decoder.decode(bytes)); }
    catch { throw Error('offline encoding'); }
}
