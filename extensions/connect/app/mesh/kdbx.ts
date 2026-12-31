import type { Kdbx, KdbxEntry, KdbxGroup, ProtectedValue } from 'kdbxweb';
import { hash, verify } from 'tweetnacl';
import { isMeshFillOrigin, type MeshFillValues } from '@keewebx/connect-sdk/mesh/provider';
import type { EntryPin } from './approval';
import { betaDemo, betaOrigin } from './beta';

function matches(url: unknown, origin: string): url is string {
    // The demo shares the app origin. Compare before URL normalization can erase an explicit port or path segment.
    if (origin === betaOrigin) return url === betaDemo;
    // Require an explicit HTTPS primary URL. Never infer schemes, resolve
    // references, or inherit the legacy client's matching of parent domains.
    if (typeof url !== 'string' || !/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(url) ||
        /[\s\\\x00-\x1f\x7f]/.test(url)) return false;
    try { return new URL(url).origin === origin; } catch { return false; }
}

function expired(item: KdbxEntry | KdbxGroup, now: number): boolean {
    return item.times.expires === true && !((item.times.expiryTime?.getTime() ?? 0) > now);
}

export interface Candidate {
    entry: KdbxEntry;
    group: KdbxGroup;
    url: string;
    account: string;
    password: ProtectedValue;
}

function enabled(db: Kdbx, group: KdbxGroup, deleted: Set<string | undefined>, now: number) {
    return !group.uuid.empty && !group.uuid.equals(db.meta.recycleBinUuid) &&
        !group.uuid.equals(db.meta.entryTemplatesGroup) && !deleted.has(group.uuid.id) &&
        group.enableSearching !== false && group.enableAutoType !== false && !expired(group, now);
}

function login(group: KdbxGroup, entry: KdbxEntry, origin: string, deleted: Set<string | undefined>, now: number) {
    if (entry.parentGroup !== group || entry.uuid.empty || deleted.has(entry.uuid.id) ||
        !entry.autoType.enabled || expired(entry, now) || entry.overrideUrl) return;
    const url = entry.fields.get('URL');
    if (!matches(url, origin)) return;
    const account = entry.fields.get('UserName');
    const password = entry.fields.get('Password');
    // A URL hit without usable fields still prevents legacy single-match autofill.
    if (typeof account !== 'string' || !account.trim() || account.length > 2048 ||
        /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\{REF:/i.test(account) ||
        !password || typeof password === 'string' || !password.byteLength ||
        password.byteLength > 32768 || password.salt.byteLength !== password.byteLength) return null;
    return { entry, group, url, account, password };
}

/** Visit only live primary fields. A malformed hierarchy must never produce a partial list. */
export function* matchingLogins(db: Kdbx, origin: string): Generator<Candidate | null> {
    if (!isMeshFillOrigin(origin) || db.groups.length !== 1 || db.groups[0].parentGroup) throw Error('Invalid lookup');
    const now = Date.now();
    const deleted = new Set(db.deletedObjects.map(item => item.uuid?.id));
    const seen = new Set<string>();
    const pending = [...db.groups];
    while (pending.length) {
        const group = pending.pop()!;
        if (seen.has(group.uuid.id)) throw Error('Invalid group');
        seen.add(group.uuid.id);
        if (!enabled(db, group, deleted, now)) continue;
        for (const child of group.groups) {
            if (child.parentGroup !== group) throw Error('Invalid hierarchy');
            pending.push(child);
        }
        for (const entry of group.entries) {
            if (seen.has(entry.uuid.id)) throw Error('Duplicate entry');
            seen.add(entry.uuid.id);
            const candidate = login(group, entry, origin, deleted, now);
            if (candidate !== undefined) yield candidate;
        }
    }
}

function uniqueMatch(db: Kdbx, origin: string): Candidate | 'ambiguous' | undefined {
    let found: Candidate | undefined;
    try {
        for (const match of matchingLogins(db, origin)) {
            if (found) return 'ambiguous';
            if (!match) return;
            found = match;
        }
        return found;
    } catch { return; }
}

/** Recheck just the selected entry and its path during approval and buffered dispatch. */
export function liveLogin(db: Kdbx, entry: KdbxEntry, origin: string) {
    const group = entry.parentGroup;
    if (!group || !group.entries.includes(entry) || db.groups.length !== 1) return;
    const now = Date.now();
    const deleted = new Set(db.deletedObjects.map(item => item.uuid?.id));
    const seen = new Set<KdbxGroup>();
    let node = group;
    for (;;) {
        if (seen.has(node) || !enabled(db, node, deleted, now)) return;
        seen.add(node);
        if (!node.parentGroup) break;
        if (!node.parentGroup.groups.includes(node)) return;
        node = node.parentGroup;
    }
    if (node === db.groups[0]) return login(group, entry, origin, deleted, now);
}

/** Local change detector. No password, digest, or database handle goes into an approval prompt. */
export class Selection {
    readonly pin: EntryPin;
    private readonly objects: WeakSet<object>;
    private readonly modified: number;
    private readonly url: string;
    private readonly masked: Uint8Array;
    private readonly salt: Uint8Array;

    constructor({ entry, group, url, account, password }: Candidate, origin: string) {
        this.pin = Object.freeze({ id: entry.uuid.id, account, origin, revision: crypto.randomUUID() });
        this.objects = new WeakSet<object>([entry, group, password]);
        this.modified = entry.lastModTime;
        this.url = url;
        // A KDBX edit can replace or mutate a protected value before updating
        // its timestamp. Compare masked bytes and their mask independently.
        this.masked = hash(password.value);
        this.salt = hash(password.salt);
    }

    read(match: Candidate): MeshFillValues {
        if (!this.current(match)) throw Error('Entry unavailable');
        const bytes = match.password.getBinary();
        try {
            return { username: match.account, password: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
        } finally { bytes.fill(0); }
    }

    current({ entry, group, url, account, password }: Candidate): boolean {
        return this.objects.has(entry) && this.objects.has(group) && this.objects.has(password) &&
            this.pin.id === entry.uuid.id && this.modified === entry.lastModTime && this.url === url &&
            this.pin.account === account && verify(this.masked, hash(password.value)) && verify(this.salt, hash(password.salt));
    }
}

/** Bound to one already-authorized, unlocked database and one approved site.
 * Use behind AppFillApproval. The host owns the lock and revocation epoch.
 */
export class KdbxFillSource {
    private readonly bound = new WeakSet<Kdbx>();
    private selection?: Selection;
    private multiple = false;

    constructor(private readonly currentDatabase: () => Kdbx | undefined, private readonly origin: string) {
        if (!isMeshFillOrigin(origin)) throw Error('Invalid fill origin');
        const db = currentDatabase();
        if (db) this.bound.add(db);
    }

    select(origin: string): EntryPin | undefined {
        this.multiple = false;
        if (origin !== this.origin) return;
        const match = this.lookup();
        if (!match) return;
        if (!this.selection?.current(match)) this.selection = new Selection(match, origin);
        return this.selection.pin;
    }

    // Local feedback from the existing lookup. Never run a second credential scan.
    get ambiguous() { return this.multiple; }

    read(pin: EntryPin): MeshFillValues {
        const selection = this.selection;
        const match = this.lookup();
        if (!selection || !match || pin.origin !== this.origin || pin.id !== selection.pin.id ||
            pin.account !== selection.pin.account || pin.revision !== selection.pin.revision) throw Error('Entry unavailable');
        return selection.read(match);
    }

    private lookup() {
        const db = this.currentDatabase();
        const match = db && this.bound.has(db) ? uniqueMatch(db, this.origin) : undefined;
        this.multiple = match === 'ambiguous';
        if (!match || match === 'ambiguous') {
            this.selection = undefined;
            return;
        }
        return match;
    }
}
