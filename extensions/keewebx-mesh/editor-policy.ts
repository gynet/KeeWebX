import { check, isDigest, verify, type Identity } from '@keewebx/crypto';

export interface EditorPolicy {
    owner: string;
    networkId: string;
    ownerAdmission: string | null;
    vault: string;
    version: number;
    members: { key: string; admission: string | null; id: string }[];
    signature: string;
}

type Body = Omit<EditorPolicy, 'signature'>;
type Fields = Omit<Body, 'owner'>;

const validKey = (key: string) => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
const fields = ['networkId', 'ownerAdmission', 'vault', 'version', 'members'];

function exact(value: unknown, names: string[], array = false) {
    check(typeof value === 'object' && value !== null && Array.isArray(value) === array &&
        Reflect.ownKeys(value).length === names.length + Number(array) && names.every(name => {
            const field = Object.getOwnPropertyDescriptor(value, name);
            return field?.enumerable && 'value' in field;
        }), 'editor policy fields');
}

function body(owner: string, { networkId, ownerAdmission, vault, version, members: input }: Fields,
    issuing: boolean): Body {
    check(validKey(owner) && isDigest(networkId) && isDigest(vault) &&
        (ownerAdmission === null || isDigest(ownerAdmission)) && Number.isSafeInteger(version) && version > 0,
        'editor policy header');
    check(Array.isArray(input) && input.length <= 64, 'editor policy size');
    const indexes = Array.from({ length: input.length }, (_, index) => String(index));
    exact(input, indexes, true);
    // Only the network owner can have a null admission. The caller pins
    // actual roster identities and the vault independently of the signature.
    const admissions = new Set([ownerAdmission]);
    const ids = new Set<string>();
    const members = indexes.map((_, index) => {
        const member = input[index];
        exact(member, ['key', 'admission', 'id']);
        const { key, admission, id } = member;
        check(validKey(key) && key !== owner && (admission === null || isDigest(admission)) &&
            !admissions.has(admission) && isDigest(id) && !ids.has(id), 'editor policy member');
        admissions.add(admission);
        ids.add(id);
        return Object.freeze({ key, admission, id });
    });
    if (issuing) members.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    check(members.every(({ key }, i) => !i || members[i - 1].key < key), 'editor policy order');
    Object.freeze(members);
    return { owner, networkId, ownerAdmission, vault, version, members };
}

function payload({ owner, networkId, ownerAdmission, vault, version, members }: Body) {
    return JSON.stringify(['kwx/editor-policy/1', owner, networkId, ownerAdmission, vault, version,
        members.map(({ key, admission, id }) => [key, admission, id])]);
}

async function verified(policy: Body, data: Uint8Array<ArrayBuffer>, signature: string): Promise<EditorPolicy> {
    check(typeof signature === 'string', 'editor policy signature');
    await verify(policy.owner, data, signature);
    return Object.freeze({ ...policy, signature });
}

export async function signEditorPolicy(me: Identity, input: Fields): Promise<EditorPolicy> {
    exact(input, fields);
    const policy = body(me.publicKey, input, true);
    const data = new TextEncoder().encode(payload(policy));
    return verified(policy, data, await me.sign(data.slice()));
}

export async function verifyEditorPolicy(value: unknown): Promise<EditorPolicy> {
    exact(value, [...fields, 'owner', 'signature']);
    const input = value as EditorPolicy;
    const policy = body(input.owner, input, false);
    return verified(policy, new TextEncoder().encode(payload(policy)), input.signature);
}

/** Compare verified policies. Re-signing an unchanged grant list at the
 * same version is idempotent even when ECDSA produces a new signature. */
export function policyOrder(previous: EditorPolicy | undefined, next: EditorPolicy): 'newer' | 'same' | 'stale' | 'fork' {
    if (!previous) return 'newer';
    if (previous.owner !== next.owner || previous.networkId !== next.networkId ||
        previous.vault !== next.vault || previous.ownerAdmission !== next.ownerAdmission) return 'fork';
    if (next.version !== previous.version) return next.version > previous.version ? 'newer' : 'stale';
    return payload(previous) === payload(next) ? 'same' : 'fork';
}
