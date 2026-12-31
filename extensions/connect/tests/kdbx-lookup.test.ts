import { expect, test } from 'bun:test';
import { Credentials, Kdbx, ProtectedValue } from 'kdbxweb';
import { queryProtocol, type QueryRequest, type SelectRequest } from '@keewebx/connect-sdk/mesh/query';
import { maxMatches, newMatchRef } from '@keewebx/connect-sdk/mesh/query-provider';
import { betaDemo, betaOrigin } from '../app/mesh/beta';
import { findKdbxMatches, type LookupReview } from '../app/mesh/kdbx-lookup';

const site = 'https://login.example.test:9443';

function fixture(origin = site) {
    const db = Kdbx.create(new Credentials(null), 'Personal');
    const file = { db, name: 'Personal' };
    const group = db.createGroup(db.getDefaultGroup(), 'Logins');
    let reads = 0;
    let scratch: Uint8Array | undefined;
    function add(url: string, title = 'Primary') {
        const entry = db.createEntry(group);
        const password = ProtectedValue.fromString('synthetic-' + title);
        const read = password.getBinary.bind(password);
        password.getBinary = () => { reads++; return scratch = read(); };
        entry.fields.set('URL', url);
        entry.fields.set('Title', title);
        entry.fields.set('UserName', 'demo');
        entry.fields.set('Password', password);
        return { entry, password };
    }
    const request: QueryRequest = { kind: 'query', origin, protocol: queryProtocol, queryId: newMatchRef() };
    const select: SelectRequest = { ...request, kind: 'select', requestId: newMatchRef(), matchToken: newMatchRef() };
    const controller = new AbortController();
    const state = { current: true, approve: true };
    const prompts: LookupReview[] = [];
    const query = (remaining = maxMatches) => findKdbxMatches(file, request, controller.signal, {
        clientKey: '04' + '1'.repeat(128), current: () => state.current, remaining
    }, {
        name: vault => vault.name,
        async confirm(review) { prompts.push(review); return state.approve; }
    });
    return { db, file, group, query, add, select, prompts, state, controller,
        reads: () => reads, scratch: () => scratch, signal: controller.signal };
}

test('canonical HTTPS origin includes the port but permits different paths, queries and fragments', () => {
    const { query, add, reads } = fixture();
    expect(query()).toHaveLength(0);
    for (const url of [site, site + '/', site + '/settings/login?return=/billing#card',
        'https://LOGIN.example.test:9443/other', site + '/auth?email=user@example.test']) add(url);
    expect(query()).toHaveLength(5);
    expect(reads()).toBe(0);
    const defaultPort = fixture('https://login.example.test');
    defaultPort.add('https://login.example.test:443/sign-in');
    expect(defaultPort.query()).toHaveLength(1);
});

test('scheme, host, port, userinfo, redirects and alternate fields cannot extend scope', () => {
    const { query, add, reads } = fixture();
    for (const url of ['http://login.example.test:9443/', 'https://login.example.test:8443',
        'https://login.example.test', 'https://login.example.test.:9443', 'https://other.test/?next=' + site,
        'https://sub.login.example.test:9443', 'https://example.test:9443', 'https://login.example.test.evil:9443',
        'https://trusted@login.example.test:9443/', 'https://login.example.test:9443@evil.test',
        'https:///login.example.test:9443', 'https://login.\nexample.test:9443', site + '\\other',
        'login.example.test:9443', '//login.example.test:9443', 'https://*.example.test:9443']) {
        add(url).entry.fields.set('URL 2', site);
    }
    add(site).entry.overrideUrl = site;
    expect(query()).toHaveLength(0);
    expect(reads()).toBe(0);
});

test('the hosted demo shares the App origin and is limited to its exact raw test URL', () => {
    const { query, add } = fixture(betaOrigin);
    for (const url of [betaOrigin, betaOrigin + '/app', betaDemo + '?x=1', betaDemo + '#login',
        betaOrigin + '/connect/./demo.html', betaOrigin + ':443/connect/demo.html']) add(url);
    expect(query()).toHaveLength(0);
    add(betaDemo);
    expect(query()).toHaveLength(1);
});

test('invalid or protected metadata never hides a valid sibling or gets unwrapped', () => {
    const { query, add, reads } = fixture();
    for (const key of ['URL', 'UserName', 'Title']) {
        const hidden = ProtectedValue.fromString('protected');
        hidden.getBinary = () => { throw Error('protected field read'); };
        hidden.getText = () => { throw Error('protected field read'); };
        add(site).entry.fields.set(key, hidden);
    }
    for (const key of ['Title', 'UserName']) {
        for (const value of ['{REF:P@T:Secret}', '\u202espoof', '\x00', 'x'.repeat(2049)])
            add(site).entry.fields.set(key, value);
    }
    add(site).entry.fields.set('Password', 'plain');
    add(site).entry.fields.set('UserName', '  ');
    add(site).entry.fields.set('Password', ProtectedValue.fromString(''));
    add(site, 'Valid');
    expect(query().map(c => c.metadata.title)).toEqual(['Valid']);
    expect(reads()).toBe(0);
});

test('matching rows have opaque per-query references and require a single explicit choice', async () => {
    const f = fixture();
    const { entry } = f.add(site);
    f.add(site, 'Second');
    const [one, two] = f.query();
    expect(one.metadata.vaultRef).toBe(two.metadata.vaultRef);
    expect(one.metadata.entryRef).not.toBe(two.metadata.entryRef);
    expect(one.metadata.versionRef).not.toBe(two.metadata.versionRef);
    expect(one.metadata.vaultRef).not.toBe(f.query()[0].metadata.vaultRef);
    expect(JSON.stringify(one.metadata)).not.toContain(entry.uuid.id);
    expect(JSON.parse(JSON.stringify(one))).toEqual({ metadata: one.metadata });
    expect(f.prompts).toHaveLength(0);
    expect(f.reads()).toBe(0);
    const approval = await two.approve(f.select, f.signal);
    expect(f.prompts).toHaveLength(1);
    expect(f.reads()).toBe(0);
    expect(approval!.read()).toEqual({ username: 'demo', password: 'synthetic-Second' });
    expect(f.scratch()?.every(byte => byte === 0)).toBe(true);
    expect(() => approval!.read()).toThrow();
    expect(await two.approve(f.select, f.signal)).toBeNull();
    expect(f.reads()).toBe(1);
});

test('a mismatched site or query, denied review or abort does not release a value', async () => {
    const f = fixture();
    f.add(site);
    for (const change of [{ origin: 'https://elsewhere.test' }, { queryId: newMatchRef() }]) {
        expect(await f.query()[0].approve({ ...f.select, ...change }, f.signal)).toBeNull();
    }
    expect(f.prompts).toHaveLength(0);
    f.state.approve = false;
    expect(await f.query()[0].approve(f.select, f.signal)).toBeNull();
    const [row] = f.query();
    f.controller.abort();
    expect(await row.approve(f.select, f.signal)).toBeNull();
    expect(f.prompts).toHaveLength(1);
    expect(f.reads()).toBe(0);
});

test('the total limit rejects overflow without truncation, including the last slot from another vault', () => {
    const f = fixture();
    for (let i = 0; i < maxMatches; i++) f.add(site);
    expect(f.query()).toHaveLength(maxMatches);
    expect(() => f.query(1)).toThrow('Too many matches');
    f.add(site);
    expect(() => f.query()).toThrow('Too many matches');
    expect(f.reads()).toBe(0);
});

test('recycled, deleted, expired and non-searchable records stay outside the initial results', () => {
    const f = fixture();
    f.db.remove(f.add(site).entry);
    f.db.addDeletedObject(f.add(site).entry.uuid, new Date());
    const expired = f.add(site).entry;
    expired.times.expires = true;
    expired.times.expiryTime = new Date(0);
    f.add(site).entry.autoType.enabled = false;
    expect(f.query()).toHaveLength(0);
    f.add(site, 'Live');
    expect(f.query().map(c => c.metadata.title)).toEqual(['Live']);
    f.group.enableSearching = false;
    expect(f.query()).toHaveLength(0);
    expect(f.reads()).toBe(0);
});

test('a malformed tree or duplicate active identity yields no partial list', () => {
    const f = fixture();
    const { entry } = f.add(site);
    const second = f.add(site).entry;
    second.uuid = entry.uuid;
    expect(() => f.query()).toThrow();
    f.group.entries.pop();
    f.group.groups.push(f.db.getDefaultGroup());
    expect(() => f.query()).toThrow();
});

function selected() {
    const f = fixture();
    const value = f.add(site);
    return { ...f, ...value, row: f.query()[0] };
}

const changes: Record<string, (f: ReturnType<typeof selected>) => void> = {
    'lock or withdrawal': f => { f.state.current = false; },
    'replaced vault': f => { f.file.db = fixture().db; },
    'renamed vault': f => { f.file.name = 'Other'; },
    'renamed title': f => f.entry.fields.set('Title', 'Other'),
    'different account': f => f.entry.fields.set('UserName', 'other'),
    'same-site URL edit': f => f.entry.fields.set('URL', site + '/new'),
    'same timestamp, new protected object': f => f.entry.fields.set('Password', ProtectedValue.fromString('other')),
    'same timestamp, changed protected bytes': f => { f.password.value[0] ^= 1; },
    'new revision': f => { f.entry.times.lastModTime = new Date(f.entry.lastModTime + 1); },
    'deleted entry': f => f.db.remove(f.entry),
    'deleted ancestor': f => f.db.remove(f.group),
    'tombstone': f => f.db.addDeletedObject(f.entry.uuid, new Date()),
    'template group': f => { f.db.meta.entryTemplatesGroup = f.group.uuid; },
    'expired entry': f => { f.entry.times.expires = true; f.entry.times.expiryTime = new Date(0); },
    'expired group': f => { f.group.times.expires = true; f.group.times.expiryTime = new Date(0); },
    'disabled search': f => { f.db.getDefaultGroup().enableSearching = false; },
    'disabled Auto-Type': f => { f.entry.autoType.enabled = false; }
};

for (const [name, change] of Object.entries(changes)) {
    test('stale row cannot prompt or read after ' + name, async () => {
        const f = selected();
        const [other] = f.query();
        const approval = await other.approve(f.select, f.signal);
        change(f);
        expect(await f.row.approve(f.select, f.signal)).toBeNull();
        expect(f.prompts).toHaveLength(1);
        expect(approval!.current()).toBe(false);
        expect(() => approval!.read()).toThrow();
        expect(f.reads()).toBe(0);
    });
}
