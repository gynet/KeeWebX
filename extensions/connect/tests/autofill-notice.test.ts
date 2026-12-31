import { afterEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { Credentials, Kdbx, ProtectedValue, XmlUtils } from 'kdbxweb';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import * as provider from '@keewebx/connect-sdk/mesh/provider';
import { betaDemo, betaOrigin } from '../app/mesh/beta';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';

// Call the same approval callback the SDK runs after authenticating the peer.
// No camera, network, real login or persistent browser state is needed.
const clientKey = '04' + '2'.repeat(128);
const request = { origin: betaOrigin, peerKey: clientKey, id: '1'.repeat(64) };
let approve: Parameters<typeof provider.serveDirectFill>[0]['approve'];
let presence: () => void;
let host: ReturnType<typeof makeHost>;
function makeHost(signal: AbortSignal) {
    return {
        signal, transport: {}, clients: [{ clientKey, admission: 'test', origin: betaOrigin }],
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
    PromptDialog: ({ cancel }: { cancel(): void }) => h('button', { onClick: cancel }, 'Deny')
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

async function mount() {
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
    doc.createElementNS = (ns, tag) => {
        const node = create(ns, tag);
        const listeners = new Map<string, EventListener>();
        return Object.assign(node, {
            style: {}, remove() { node.parentNode?.removeChild(node); },
            addEventListener(name: string, listener: EventListener) { listeners.set(name, listener); },
            removeEventListener(name: string) { listeners.delete(name); },
            click() { listeners.get('click')?.call(node, new Event('click')); }
        });
    };
    root = doc.documentElement;
    const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true, querySelector: () => null });
    Object.assign(globalThis, { window: new EventTarget(), document: page });
    const controller = new AbortController();
    host = makeHost(controller.signal);
    const db = Kdbx.create(new Credentials(ProtectedValue.fromString('synthetic')), 'Private vault');
    const file = { id: 'test', editSeq: 0, active: true, db };
    const files = [file];
    const model = { files } as unknown as AppModel;
    const read = mock(() => { throw Error('Unexpected credential read'); });
    function addLogin(target = db) {
        const entry = target.createEntry(target.getDefaultGroup());
        entry.fields.set('URL', betaDemo);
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
    expect(root.textContent).toBe('Deny');
    host.allows.mockResolvedValueOnce(false);
    await deny();
    expect(root.textContent).toBe('Deny');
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
