import { expect, test } from 'bun:test';
import { Credentials, CryptoEngine, Kdbx, ProtectedValue } from 'kdbxweb';
import { argon2 } from '../../../core/db/test/test-support/argon2';
import { AppFillApproval } from '../app/mesh/approval';
import { KdbxFillSource } from '../app/mesh/kdbx';

const site = 'https://login.example.test:9443';
const url = site + '/sign-in';
const request = { id: '1'.repeat(64), origin: site, peerKey: '04' + '2'.repeat(128) };
const credentials = () => new Credentials(ProtectedValue.fromString('synthetic-db-key'));

function fixture() {
    const db = Kdbx.create(credentials(), 'Test database');
    const root = db.getDefaultGroup();
    const group = db.createGroup(root, 'Logins');
    const entry = db.createEntry(group);
    const password = ProtectedValue.fromString('demo-only');
    entry.fields.set('UserName', 'demo@example.test');
    entry.fields.set('Password', password);
    entry.fields.set('URL', url);
    entry.fields.set('Notes', 'private notes');
    entry.fields.set('otp', ProtectedValue.fromString('private otp'));
    const open: { db?: Kdbx } = { db };
    const source = new KdbxFillSource(() => open.db, site);
    return { db, root, group, entry, password, open, source };
}

test('an encrypted KDBX round trip returns one approved login and never reads history or extra fields', async () => {
    CryptoEngine.setArgon2Impl(argon2);
    const { db, group, entry } = fixture();
    entry.pushHistory();
    entry.history[0].fields.set('Password', ProtectedValue.fromString('historical'));
    const other = db.createEntry(group);
    other.fields.set('URL', 'https://other.example.test');
    other.fields.set('Password', ProtectedValue.fromString('unrelated'));
    const opened = await Kdbx.load(await db.save(), credentials());
    const source = new KdbxFillSource(() => opened, site);
    const [active, unrelated] = opened.getDefaultGroup().groups.find(g => g.name === 'Logins')!.entries;
    for (const secret of [active.fields.get('otp'), active.history[0].fields.get('Password'),
        unrelated.fields.get('Password')]) {
        (secret as ProtectedValue).getBinary = () => { throw Error('Unexpected field read'); };
    }
    const password = active.fields.get('Password') as ProtectedValue;
    const original = password.getBinary.bind(password);
    let reads = 0;
    let scratch: Uint8Array | undefined;
    password.getBinary = () => { ++reads; return scratch = original(); };
    const gate = new AppFillApproval({
        epoch: () => 1,
        permits: (key, origin) => key === request.peerKey && origin === site,
        select: origin => source.select(origin),
        confirm: async (_, pin) => {
            expect(Object.keys(pin).sort()).toEqual(['account', 'id', 'origin', 'revision']);
            expect(pin.account).toBe('demo@example.test');
            expect(pin.origin).toBe(site);
            return true;
        },
        read: pin => source.read(pin)
    });
    const grant = await gate.decide(request, new AbortController().signal);
    expect(grant?.current()).toBe(true);
    expect(reads).toBe(0);
    expect(grant!.read()).toEqual({ username: 'demo@example.test', password: 'demo-only' });
    expect(scratch?.every(byte => byte === 0)).toBe(true);
    expect(() => grant!.read()).toThrow();
    expect(reads).toBe(1);
});

test('only the canonical granted origin and an explicit, matching primary HTTPS URL qualify', () => {
    const { entry, source } = fixture();
    for (const other of ['https://login.example.test', site + '/', site + '/sign-in', 'https://EXAMPLE.test',
        'https://sub.login.example.test:9443', 'http://login.example.test:9443']) {
        expect(source.select(other)).toBeUndefined();
    }
    entry.fields.set('URL', 'https://LOGIN.EXAMPLE.TEST:9443/sign-in?lang=en');
    expect(source.select(site)?.origin).toBe(site);
    entry.fields.set('URL 2', url);
    for (const bad of ['login.example.test:9443', 'https://login.example.test', 'https://login.example.test.evil.test:9443',
        'https://sub.login.example.test:9443', 'http://login.example.test:9443', 'https://other.test/redirect?' + url,
        'https://other.test@login.example.test:9443', 'https://login.example.test.:9443', 'https:///login.example.test:9443',
        'https://login.example.test:9443\\other', 'https://login.\nexample.test:9443']) {
        entry.fields.set('URL', bad);
        expect(source.select(site)).toBeUndefined();
    }
    expect(() => new KdbxFillSource(() => undefined, url)).toThrow();
});

test('the hosted Beta demo never selects another KeeWebX login, even on the same origin', () => {
    const origin = 'https://beta.keewebx.app';
    const demo = origin + '/connect/demo.html';
    const { db, group, entry, password } = fixture();
    const source = new KdbxFillSource(() => db, origin);
    entry.fields.set('URL 2', demo);
    password.getBinary = () => { throw Error('Unexpected KeeWebX login read'); };
    for (const other of [origin, origin + '/', origin + '/app', origin + '/connect/demo', demo + '/',
        demo + '?next=app', demo + '#login', origin + '/connect/./demo.html', origin + '/connect/%64emo.html',
        origin + ':443/connect/demo.html', origin + ':8443/connect/demo.html', 'http://beta.keewebx.app/connect/demo.html',
        'https://BETA.keewebx.app/connect/demo.html', 'https://user@beta.keewebx.app/connect/demo.html',
        'https://keewebx.app/connect/demo.html', 'https://sub.beta.keewebx.app/connect/demo.html']) {
        entry.fields.set('URL', other);
        expect(source.select(origin), other).toBeUndefined();
    }
    entry.fields.set('URL', origin + '/app');
    const allowed = db.createEntry(group);
    allowed.fields.set('URL', demo);
    allowed.fields.set('UserName', 'test');
    allowed.fields.set('Password', ProtectedValue.fromString('synthetic'));
    const pin = source.select(origin)!;
    expect(source.read(pin)).toEqual({ username: 'test', password: 'synthetic' });
    allowed.fields.set('URL', origin + '/app');
    expect(() => source.read(pin)).toThrow('Entry unavailable');
});

test('protected metadata, unprotected secrets and references are unavailable without any secret read', () => {
    for (const field of ['UserName', 'URL']) {
        const { entry, source } = fixture();
        const hidden = ProtectedValue.fromString(entry.fields.get(field) as string);
        hidden.getBinary = () => { throw Error('Unexpected protected metadata read'); };
        entry.fields.set(field, hidden);
        expect(source.select(site)).toBeUndefined();
    }
    const { entry, source } = fixture();
    entry.fields.set('UserName', '{REF:U@T:another}');
    expect(source.select(site)).toBeUndefined();
    entry.fields.set('UserName', 'account');
    entry.fields.set('Password', 'plain');
    expect(source.select(site)).toBeUndefined();
});

test('a matching UUID in another database cannot inherit a pin, including after a lock', () => {
    const { open, source, entry, db } = fixture();
    const pin = source.select(site)!;
    const replacement = fixture();
    replacement.entry.uuid = entry.uuid;
    open.db = replacement.db;
    expect(source.select(site)).toBeUndefined();
    expect(() => source.read(pin)).toThrow();
    open.db = undefined;
    const locked = new KdbxFillSource(() => open.db, site);
    open.db = db;
    expect(locked.select(site)).toBeUndefined();
    expect(() => source.read(pin)).toThrow();
});

test('untrusted pin substitutions cannot read even when the selected entry still exists', () => {
    const { source } = fixture();
    const pin = source.select(site)!;
    for (const field of Object.keys(pin)) {
        expect(() => source.read({ ...pin, [field]: 'mismatch' })).toThrow('Entry unavailable');
    }
});

const changes: Record<string, (state: ReturnType<typeof fixture>) => void> = {
    'account changed': ({ entry }) => entry.fields.set('UserName', 'different'),
    'URL path changed': ({ entry }) => entry.fields.set('URL', site + '/other'),
    'password replaced': ({ entry }) => entry.fields.set('Password', ProtectedValue.fromString('replacement')),
    'masked bytes changed': ({ password }) => { password.value[0] ^= 1; },
    'mask changed': ({ password }) => { password.salt[0] ^= 1; },
    'new revision': ({ entry }) => { entry.times.lastModTime = new Date(entry.lastModTime + 1); },
    'entry replaced': ({ entry, group }) => { group.entries[0] = Object.assign(Object.create(Object.getPrototypeOf(entry)), entry); },
    'entry moved': ({ db, root, entry }) => db.move(entry, root),
    'duplicate': ({ db, root, entry }) => { db.createEntry(root).fields = new Map(entry.fields); },
    'recycle bin': ({ db, group }) => db.remove(group),
    'template group': ({ db, group }) => { db.meta.entryTemplatesGroup = group.uuid; },
    'tombstone': ({ db, entry }) => db.addDeletedObject(entry.uuid, new Date()),
    'entry disabled': ({ entry }) => { entry.autoType.enabled = false; },
    'disabled ancestor': ({ root, group }) => { root.enableSearching = false; group.enableSearching = true; },
    'auto-type disabled': ({ group }) => { group.enableAutoType = false; },
    'entry expired': ({ entry }) => { entry.times.expires = true; entry.times.expiryTime = new Date(0); },
    'group expired': ({ group }) => { group.times.expires = true; group.times.expiryTime = new Date(0); },
    'broken group tree': ({ group, root }) => { group.groups.push(root); },
    'second root detached from disabled ancestor': ({ db, group, root }) => { root.enableSearching = false; db.groups.push(group); }
};

for (const [name, change] of Object.entries(changes)) {
    test('a pending selection becomes invalid before reading when ' + name, () => {
        const state = fixture();
        const pin = state.source.select(site)!;
        expect(pin).toBeDefined();
        change(state);
        expect(() => state.source.read(pin)).toThrow('Entry unavailable');
        expect(state.source.select(site)?.revision).not.toBe(pin.revision);
    });
}
