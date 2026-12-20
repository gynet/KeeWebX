import { KdbxBinaries, KdbxEntry, KdbxGroup, ProtectedValue,
    type Kdbx, type KdbxBinary, type KdbxBinaryWithHash } from 'kdbxweb';
import { sameBytes } from 'comp/app/vault-merge';

const categories = ['title', 'username', 'password', 'url', 'notes', 'otp', 'custom',
    'tags', 'attachments', 'icon', 'expiry', 'settings'] as const;
export type VaultVersionField = typeof categories[number];
export interface VaultVersionChange {
    object: 'entry' | 'group' | 'vault';
    kind: 'added' | 'removed' | 'trashed' | 'restored' | 'moved' | 'renamed' | 'edited';
    title: string;
    fields: VaultVersionField[];
}

type Item = KdbxEntry | KdbxGroup;
interface Location {
    item: Item;
    parent?: string;
    trashed: boolean;
}

// Match across snapshots by identity, never by display name or array position.
// Inherit trash status so moving a whole group also accounts for its contents.
function index(db: Kdbx) {
    const result = new Map<string, Location>();
    const bin = db.meta.recycleBinUuid?.id;
    function visit(item: Item, parent?: string, trashed = false) {
        const id = item.uuid.id;
        if (item.uuid.empty || result.has(id)) throw Error('Ambiguous vault history');
        result.set(id, { item, parent, trashed });
        if (item instanceof KdbxGroup) {
            const inTrash = trashed || id === bin;
            for (const entry of item.entries) visit(entry, id, inTrash);
            for (const group of item.groups) visit(group, id, inTrash);
        }
    }
    for (const root of db.groups) visit(root);
    return result;
}

function title(item: Item) {
    const value = item instanceof KdbxEntry ? item.fields.get('Title') : item.name;
    // No field-reference expansion, protected titles or fallback to other fields.
    return typeof value === 'string' && !/\{REF:/i.test(value) ? value : '';
}

function category(key: string): VaultVersionField {
    switch (key) {
        case 'Title': return 'title';
        case 'UserName': return 'username';
        case 'Password': return 'password';
        case 'URL': return 'url';
        case 'Notes': return 'notes';
        default: return /^(otp|TOTP Seed|TOTP Settings|(?:Time|Hmac)Otp-.+)$/i.test(key) ? 'otp' : 'custom';
    }
}

// Never stringify field values. Independent loads have different in-memory
// representations even when the protected content has not changed.
function equalValue(a: string | KdbxBinary, b: string | KdbxBinary | undefined) {
    if (a === b) return true;
    if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) return sameBytes(new Uint8Array(a), new Uint8Array(b));
    if (!(a instanceof ProtectedValue && b instanceof ProtectedValue)) return false;
    const left = a.getBinary();
    let right: Uint8Array | undefined;
    try {
        right = b.getBinary();
        return sameBytes(left, right);
    } finally {
        left.fill(0);
        right?.fill(0);
    }
}

function equalAttachment(a: KdbxBinary | KdbxBinaryWithHash, b: KdbxBinary | KdbxBinaryWithHash) {
    if (KdbxBinaries.isKdbxBinaryWithHash(a) && KdbxBinaries.isKdbxBinaryWithHash(b)) return a.hash === b.hash;
    return equalValue(KdbxBinaries.isKdbxBinaryWithHash(a) ? a.value : a,
        KdbxBinaries.isKdbxBinaryWithHash(b) ? b.value : b);
}

function equalMap<T>(a: ReadonlyMap<string, T> | undefined, b: ReadonlyMap<string, T> | undefined,
    equal: (left: T, right: T) => boolean) {
    if ((a?.size ?? 0) !== (b?.size ?? 0)) return false;
    if (!a || !b) return true;
    for (const [key, item] of a) {
        const other = b.get(key);
        if (other === undefined || !equal(item, other)) return false;
    }
    return true;
}

function entryChanges(a: KdbxEntry, b: KdbxEntry, changes: Set<VaultVersionField>) {
    for (const [key, value] of a.fields) {
        if (!equalValue(value, b.fields.get(key))) changes.add(category(key));
    }
    for (const key of b.fields.keys()) if (!a.fields.has(key)) changes.add(category(key));
    if ((a.overrideUrl ?? '') !== (b.overrideUrl ?? '')) changes.add('url');
    if (!equalMap(a.binaries, b.binaries, equalAttachment)) changes.add('attachments');
    const x = a.autoType, y = b.autoType;
    if ((a.fgColor ?? '') !== (b.fgColor ?? '') || (a.bgColor ?? '') !== (b.bgColor ?? '') ||
        a.qualityCheck !== b.qualityCheck ||
        x.enabled !== y.enabled || x.obfuscation !== y.obfuscation ||
        (x.defaultSequence ?? '') !== (y.defaultSequence ?? '') || x.items.length !== y.items.length ||
        x.items.some((v, i) => v.window !== y.items[i].window || v.keystrokeSequence !== y.items[i].keystrokeSequence)) {
        changes.add('settings');
    }
}

function itemChanges(a: Item, b: Item, mirroredRename: boolean) {
    const changes = new Set<VaultVersionField>();
    if (a instanceof KdbxEntry && b instanceof KdbxEntry) {
        entryChanges(a, b, changes);
    } else if (a instanceof KdbxGroup && b instanceof KdbxGroup) {
        if (!mirroredRename && a.name !== b.name) changes.add('title');
        if ((a.notes ?? '') !== (b.notes ?? '')) changes.add('notes');
        if ((a.enableAutoType ?? null) !== (b.enableAutoType ?? null) ||
            (a.enableSearching ?? null) !== (b.enableSearching ?? null) ||
            (a.defaultAutoTypeSeq ?? '') !== (b.defaultAutoTypeSeq ?? '')) changes.add('settings');
    } else throw Error('Ambiguous vault history');

    if (a.icon !== b.icon || a.customIcon?.id !== b.customIcon?.id) changes.add('icon');
    if (a.tags.length !== b.tags.length || a.tags.some((tag, i) => tag !== b.tags[i])) changes.add('tags');
    if (!equalMap(a.customData, b.customData, (x, y) => x.value === y.value)) changes.add('custom');
    if (!!a.times.expires !== !!b.times.expires ||
        (a.times.expires && a.times.expiryTime?.getTime() !== b.times.expiryTime?.getTime())) changes.add('expiry');
    return categories.filter(field => changes.has(field));
}

function vaultChanges(a: Kdbx['meta'], b: Kdbx['meta']): VaultVersionField[] {
    const fields: VaultVersionField[] = [];
    if (a.name !== b.name) fields.push('title');
    if ((a.defaultUser ?? '') !== (b.defaultUser ?? '')) fields.push('username');
    if ((a.desc ?? '') !== (b.desc ?? '')) fields.push('notes');
    if (!equalMap(a.customData, b.customData, (x, y) => x.value === y.value)) fields.push('custom');
    if (a.recycleBinEnabled !== b.recycleBinEnabled || a.historyMaxItems !== b.historyMaxItems ||
        a.historyMaxSize !== b.historyMaxSize || a.keyChangeForce !== b.keyChangeForce ||
        a.keyChangeRec !== b.keyChangeRec || a.mntncHistoryDays !== b.mntncHistoryDays ||
        a.entryTemplatesGroup?.id !== b.entryTemplatesGroup?.id || a.color !== b.color) fields.push('settings');
    return fields;
}

function classify(prior: Location, next: Location, fields: VaultVersionField[]): VaultVersionChange['kind'] | undefined {
    if (prior.trashed !== next.trashed) return next.trashed ? 'trashed' : 'restored';
    if (prior.parent !== next.parent) return 'moved';
    if (fields.includes('title')) return 'renamed';
    if (fields.length) return 'edited';
}

/** Describe saved content only. Access times, navigation state, item ordering and
 * internal history bookkeeping are not independent edits to the vault. */
export function vaultVersionChanges(before: Kdbx, after: Kdbx): VaultVersionChange[] {
    const previous = index(before), current = index(after);
    const changes: VaultVersionChange[] = [];
    const vault = vaultChanges(before.meta, after.meta);
    const renamed = vault.includes('title');
    if (vault.length) changes.push({ object: 'vault', kind: renamed ? 'renamed' : 'edited',
        title: after.meta.name ?? '', fields: vault });

    for (const [id, next] of current) {
        const prior = previous.get(id);
        const item = next.item;
        const object = item instanceof KdbxEntry ? 'entry' : 'group';
        if (!prior) {
            changes.push({ object, kind: 'added', title: title(item), fields: [] });
            continue;
        }
        // Saving the database name updates the default group's name too.
        const mirrored = renamed && item === after.groups[0] && item.name === after.meta.name;
        const fields = itemChanges(prior.item, item, mirrored);
        const kind = classify(prior, next, fields);
        if (kind) changes.push({ object, kind, title: title(item), fields });
    }
    for (const [id, { item }] of previous) {
        if (!current.has(id)) changes.push({ object: item instanceof KdbxEntry ? 'entry' : 'group',
            kind: 'removed', title: title(item), fields: [] });
    }
    return changes;
}
