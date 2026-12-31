import { afterEach, expect, mock, test } from 'bun:test';
import { h, render, type ComponentChildren } from 'preact';
import { act } from 'preact/test-utils';
import { Credentials, Kdbx, ProtectedValue, XmlUtils } from 'kdbxweb';
import { getSessionAccess } from 'comp/app/session-access';
import { Events } from 'framework/events';
import type { AppModel } from 'models/app-model';
import * as provider from '@keewebx/connect-sdk/mesh/provider';
import { withLookupClient } from '@keewebx/connect-sdk/mesh/query';
import { ConnectDiscovery } from '@keewebx/connect-sdk/mesh/discovery';
import { betaDemo, betaOrigin } from '../app/mesh/beta';
import { generateIdentity, identity, nonce } from '../../../shared/crypto/src';
import { wire } from '../../../shared/connect/tests/pair-wire';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';

// Call the same approval callback the SDK runs after authenticating the peer.
// No camera, network, real login or persistent browser state is needed.
const keys = await generateIdentity();
const clientKey = (await identity(keys)).publicKey;
const owner = await identity(await generateIdentity());
const link = { ownerKey: owner.publicKey, clientKey, origin: betaOrigin, admission: nonce(), networkId: nonce(), secret: nonce() };
const request = { origin: betaOrigin, peerKey: clientKey, id: '1'.repeat(64) };
let approve: Parameters<typeof provider.serveDirectFill>[0]['approve'];
let presence: () => void;
let host: ReturnType<typeof makeHost>;
function makeHost(signal: AbortSignal, model: AppModel, enabled: boolean) {
    return {
        signal, ...wire(), network: { relays: [], stun: [] }, clients: [link],
        lookup: mock(async (admission: string, active: AbortSignal) => {
            if (!enabled || admission !== link.admission) throw Error('Fill only');
            return { signal: active, identity: owner, files: model.files, link,
                current: () => !active.aborted, async verify() {} };
        }),
        verify: mock(async () => {}), allows: mock(async () => true)
    };
}
mock.module('@keewebx/connect-sdk/mesh/provider', () => ({
    ...provider,
    serveDirectFill(options: Parameters<typeof provider.serveDirectFill>[0]) {
        approve = options.approve;
        return new Promise<'presence' | undefined>(resolve => {
            presence = () => resolve('presence');
            options.signal.addEventListener('abort', () => resolve(undefined), { once: true });
        });
    }
}));
mock.module('../app/mesh/autofill', () => ({ useAutofillHost: () => ({ host }) }));
mock.module('app/i18n', () => ({ t: (text: string, arg: string) => text.replace('{}', arg) }));
mock.module('app/vault-location', () => ({ vaultDisplayName: () => 'Private vault' }));
mock.module('app/prompt-dialog', () => ({
    PromptDialog: ({ cancel, children }: { cancel(): void; children: ComponentChildren }) =>
        h('section', null, h('button', { onClick: cancel }, 'Deny'), children)
}));
const { AutofillListener } = await import('../app/mesh/autofill-listener');

const originals = ['window', 'document'].map(name =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
let root: Element;
afterEach(async () => {
    await act(() => render(null, root));
    for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    }
});

async function mount(enabled = false) {
    const doc = XmlUtils.parse('<root/>');
    const create = doc.createElementNS.bind(doc);
    // Keep nodeValue in sync when Preact updates the XML DOM's Text.data.
    const text = doc.createTextNode.bind(doc);
    doc.createTextNode = value => {
        const node = text(value);
        Object.defineProperty(node, 'data', {
            get: () => node.nodeValue, set: (next: string) => { node.nodeValue = next; }
        });
        return node;
    };
    doc.createElementNS = ((ns: string | null, tag: string) => {
        const node = create(ns, tag);
        const listeners = new Map<string, EventListener>();
        return Object.assign(node, {
            style: {}, remove() { node.parentNode?.removeChild(node); },
            addEventListener(name: string, listener: EventListener) { listeners.set(name, listener); },
            removeEventListener(name: string) { listeners.delete(name); },
            click() { listeners.get('click')?.call(node, new Event('click')); }
        });
    }) as Document['createElementNS'];
    root = doc.documentElement;
    const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true, querySelector: () => null });
    Object.assign(globalThis, { window: new EventTarget(), document: page });
    const controller = new AbortController();
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString('synthetic')), 'Private vault');
    const file = { id: 'test', name: 'Private vault', editSeq: 0, active: true, db };
    const files = [file];
    const model = { files } as unknown as AppModel;
    host = makeHost(controller.signal, model, enabled);
    const read = mock(() => { throw Error('Unexpected credential read'); });
    function addLogin(target = db, title = '') {
        const entry = target.createEntry(target.getDefaultGroup());
        entry.fields.set('URL', betaDemo);
        entry.fields.set('Title', title);
        entry.fields.set('UserName', 'private-account');
        const password = ProtectedValue.fromString('synthetic');
        password.getBinary = read;
        entry.fields.set('Password', password);
    }
    await act(() => render(h(AutofillListener, { model } as Parameters<typeof AutofillListener>[0]), root));
    const deny = (params = request) => act(async () => {
        expect(await approve(params, new AbortController().signal)).toBeNull();
    });
    return { model, files, addLogin, read, controller, deny, page };
}

const notice = () => root.getElementsByTagName('div')[0]?.getAttribute('data-connect-autofill-status');
const click = () => act(() => (root.getElementsByTagName('button')[0] as HTMLButtonElement).click());

test('a completed presence check reopens the approval listener without a retry delay', async () => {
    await mount();
    const previous = approve;
    using clock = deadlineClock();
    presence();
    await Bun.sleep(0);
    expect(approve).not.toBe(previous);
    expect(host.allows).not.toHaveBeenCalled();
    expect(clock.pendingCount).toBe(0);
});

test('a restricted browser gets the same denial for missing access, no eligible login and ambiguous logins', async () => {
    const { deny, addLogin, read } = await mount();
    host.allows.mockResolvedValueOnce(false);
    await deny();
    expect(notice()).toBe('access');
    expect(root.textContent).toContain('Manage autofill access');
    await deny();
    expect(notice()).toBe('missing');
    expect(root.textContent).toContain(betaDemo);
    addLogin();
    addLogin();
    await deny();
    expect(notice()).toBe('ambiguous');
    expect(root.textContent).not.toContain('private-account');
    expect(root.textContent).not.toContain('Private vault');
    expect(root.textContent).not.toContain(clientKey);
    expect(read).not.toHaveBeenCalled();
    await click();
    expect(notice()).toBeUndefined();
    await deny();
    expect(notice()).toBeUndefined();
});

test('a real review replaces feedback, suppresses concurrent notices and silently handles a refusal', async () => {
    const { addLogin, deny, read } = await mount();
    await deny();
    expect(notice()).toBe('missing');
    addLogin();
    let pending!: ReturnType<typeof approve>;
    await act(async () => {
        pending = approve(request, new AbortController().signal);
        await Bun.sleep(0);
    });
    expect(notice()).toBeUndefined();
    expect(root.textContent).toContain('Deny');
    host.allows.mockResolvedValueOnce(false);
    await deny();
    expect(root.textContent).toContain('Deny');
    await click();
    expect(await pending).toBeNull();
    expect(root.textContent).toBe('');
    expect(read).not.toHaveBeenCalled();
});

test('unrecognized requests and workspaces without an active vault get no feedback', async () => {
    const { files, deny } = await mount();
    await deny({ ...request, origin: 'https://other.example.org' });
    await deny({ ...request, peerKey: '04' + '3'.repeat(128) });
    files[0].active = false;
    await deny();
    expect(host.allows).not.toHaveBeenCalled();
    expect(root.textContent).toBe('');
});

test('one eligible vault never overrides an ambiguous authorized vault', async () => {
    const { files, addLogin, deny, read } = await mount();
    addLogin();
    const other = Kdbx.create(new Credentials(ProtectedValue.fromString('dummy')), 'Second');
    files.push({ ...files[0], id: 'other', db: other });
    addLogin(other);
    addLogin(other);
    await deny();
    expect(notice()).toBe('ambiguous');
    expect(read).not.toHaveBeenCalled();
});

test('feedback clears itself twelve seconds after the first denial', async () => {
    const { deny } = await mount();
    using clock = deadlineClock();
    await deny();
    await act(() => clock.advance(11_999));
    expect(notice()).toBe('missing');
    await act(() => clock.advance(1));
    expect(notice()).toBeUndefined();
});

test.each(['hide', 'revoke', 'lock'])('clear local feedback on %s', async action => {
    const { model, page, controller, deny } = await mount();
    await deny();
    expect(notice()).toBe('missing');
    await act(() => {
        if (action === 'hide') {
            page.hidden = true;
            page.dispatchEvent(new Event('visibilitychange'));
        } else if (action === 'lock') getSessionAccess(model).beginSecuring();
        else controller.abort();
    });
    expect(root.textContent).toBe('');
});

async function until(done: () => boolean) {
    for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(5);
    expect(done()).toBe(true);
}

function browser() {
    return {
        network: host.network, transport: host.transport, signal: host.signal, profile: { keys, link },
        origin: betaOrigin, provider: { id: owner.publicKey, name: 'Test' }, timeoutMs: 2000,
        current: () => true, async deliver() { throw Error('Unexpected fill'); }
    };
}

test('fill-only grants open no lookup route and never poll for permission', async () => {
    using clock = deadlineClock();
    await mount();
    clock.advance(120_000);
    await Bun.sleep(0);
    expect(host.lookup).toHaveBeenCalledTimes(1);
    expect(host.endpoints).toHaveLength(0);
    expect(clock.pendingCount).toBe(0);
});

test('the discovery SDK can find an App listener from an empty cache and drops its choices on hide', async () => {
    const { files, page, addLogin, read } = await mount(true);
    files[0].name = 'Only this vault';
    addLogin(undefined, 'Site');
    const discovery = new ConnectDiscovery({ ...browser(), providers: [], onChange() {} });
    try {
        await Promise.all([
            provider.sendDirectDirectory(browser(), owner, link, [owner.publicKey], host.signal),
            discovery.refresh()
        ]);
        const [row] = discovery.snapshot.sources[0].matches;
        expect(row.title).toBe('Site');
        expect(row.vaultName).toBe('Only this vault');
        await act(() => {
            page.hidden = true;
            page.dispatchEvent(new Event('visibilitychange'));
        });
        await until(() => discovery.snapshot.sources[0]?.status === 'unavailable');
        await expect(discovery.requestFill(row)).rejects.toThrow();
        expect(root.textContent).toBe('');
        expect(read).not.toHaveBeenCalled();
    } finally { discovery.close(); }
});

test('a signed list and refresh are silent, and only the chosen title reaches review', async () => {
    const { addLogin, read, deny } = await mount(true);
    addLogin(undefined, 'Personal');
    addLogin(undefined, 'Billing');
    const rows = await withLookupClient(browser(), client => client.query(betaOrigin));
    expect(rows.map(row => row.title)).toEqual(['Personal', 'Billing']);
    expect(root.textContent).toBe('');
    expect(read).not.toHaveBeenCalled();
    const pending = withLookupClient(browser(), async client => {
        const fresh = await client.query(betaOrigin);
        return client.requestFill(fresh[1]);
    });
    await until(() => !!root.textContent);
    expect(root.textContent).toContain('Billing');
    expect(root.textContent).not.toContain('Personal');
    expect(root.textContent).toContain('Private vault');
    expect(root.textContent).toContain('private-account');
    expect(host.lookup.mock.calls[0][1].aborted).toBe(true);
    await deny(); // Direct requests cannot supersede the active review.
    expect(host.allows).not.toHaveBeenCalled();
    await click();
    expect(await pending).toBe('denied');
    expect(read).not.toHaveBeenCalled();
});

test('lookup timeout backs off and starts a fresh lease without restarting direct fills', async () => {
    using clock = deadlineClock();
    const { controller } = await mount(true);
    const direct = approve;
    await until(() => host.endpoints.length === 1);
    clock.advance(60_000);
    await until(() => host.endpoints[0].closed && clock.pendingCount === 1);
    clock.advance(1199);
    await Bun.sleep(0);
    expect(host.lookup).toHaveBeenCalledTimes(1);
    clock.advance(1);
    await until(() => host.endpoints.length === 2);
    expect(approve).toBe(direct);
    controller.abort();
    expect(host.endpoints[1].closed).toBe(true);
    clock.advance(120_000);
    expect(host.lookup).toHaveBeenCalledTimes(2);
});

test.each(['hide', 'lock', 'edit', 'disconnect'])('lookup review aborts on %s and a fresh session can list again', async reason => {
    using clock = deadlineClock();
    const { model, addLogin, page, read } = await mount(true);
    addLogin(undefined, 'Selected');
    const peer = new AbortController();
    const pending = withLookupClient({ ...browser(), signal: peer.signal }, async client =>
        client.requestFill((await client.query(betaOrigin))[0])).catch(() => 'cancelled');
    await until(() => !!root.textContent);
    expect(root.textContent).toContain('Selected');
    const access = getSessionAccess(model);
    await act(() => {
        if (reason === 'hide') {
            page.hidden = true;
            page.dispatchEvent(new Event('visibilitychange'));
        } else if (reason === 'lock') access.beginSecuring();
        else if (reason === 'disconnect') peer.abort();
        else Events.emit('file-changed');
    });
    expect(await pending).toBe('cancelled');
    await until(() => root.textContent === '');
    expect(host.lookup.mock.calls[0][1].aborted).toBe(true);
    if (reason === 'hide') {
        page.hidden = false;
        page.dispatchEvent(new Event('visibilitychange'));
    } else if (reason === 'lock') {
        const epoch = access.requireRecovery(access.epoch);
        await access.prepareRecovery(epoch);
        await access.verifyVault(epoch, 'test', { password: 'synthetic' });
        access.resumeRecovery(epoch);
    } else if (reason === 'disconnect') clock.advance(1200);
    expect(await withLookupClient(browser(), client => client.query(betaOrigin))).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
});
