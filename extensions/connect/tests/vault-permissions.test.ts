import { afterEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { XmlUtils } from 'kdbxweb';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { browserScope } from '../app/mesh/beta';

mock.module('app/i18n', () => ({ t: (text: string, ...args: string[]) =>
    args.reduce((label, value) => label.replace('{}', value), text) }));
mock.module('app/vault-location', () => ({ vaultDisplayName: (_: AppModel, file: FileModel) => file.name }));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
const hints = new Map<string, { name: string; clientType: 'userscript' | 'extension'; version: string;
    online: boolean; capabilities: string[] }>();
mock.module('../app/mesh/notification-settings', () => ({
    useClientHint: (link: AutofillLink) => hints.get(link.admission),
    NotificationSettings: ({ link }: { link: AutofillLink }) => 'Notifications for ' + link.admission
}));
const { Permissions, VaultSummary } = await import('../app/mesh/vault-permissions');
const { BrowserRow } = await import('../app/mesh/browser-row');

const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
let root: Element;
afterEach(async () => {
    await act(() => render(null, root));
    hints.clear();
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
});

test('a Connect row distinguishes verified client hints, pairing and live status without granting sync rights', async () => {
    const { props, client } = fixture();
    const link = { ...client, origin: browserScope };
    const toggle = mock(() => {});
    const show = async (open = false) => {
        await act(() => render(h(BrowserRow, { ...props, link, toggle, open }), root));
        await act(() => Bun.sleep(0));
    };
    await show();
    expect(root.textContent).toContain('Connect browser · 0123456789');
    expect(root.textContent).toContain('Paired');
    expect(root.textContent).not.toMatch(/Online|Userscript|Extension|Notifications for/);
    const control = root.getElementsByTagName('button')[0];
    expect(control.getAttribute('aria-label')).toBe('Manage autofill access');
    await show(true);
    expect(control.getAttribute('aria-expanded')).toBe('true');
    expect(root.textContent).toContain('live status are unavailable');
    hints.set(link.admission, { name: 'Firefox', clientType: 'userscript', version: '1.2.3',
        online: false, capabilities: ['push.send.v1'] });
    await show(true);
    expect(root.textContent).toContain('Firefox · Connect Userscript');
    expect(root.textContent).toContain('Not connected');
    expect(root.textContent).toContain('Push support · Send');
    expect(root.textContent).toContain('v1.2.3');
    expect(root.textContent).toContain('Notifications for one');
    hints.set(link.admission, { name: 'Chrome', clientType: 'extension', version: '2.0',
        online: true, capabilities: [] });
    await show(true);
    expect(root.textContent).toContain('Chrome · Connect Extension');
    expect(root.textContent).toContain('Online');
    expect(root.textContent).toContain('Push support · None reported');
    expect(root.textContent).not.toMatch(/Remove device|Remove$|Transfer ownership|private-prefix/);
});

test('an exact-origin pairing does not expose browser-wide reminders even with push support', async () => {
    const { props, client } = fixture();
    const link = { ...client, origin: 'https://example.org' };
    hints.set(link.admission, { name: 'Firefox', clientType: 'userscript', version: '1.2.3',
        online: true, capabilities: ['push.send.v1'] });
    await act(() => render(h(BrowserRow, { ...props, link, toggle: () => {}, open: true }), root));
    await act(() => Bun.sleep(0));
    expect(root.textContent).toContain('Only logins with this exact HTTPS origin');
    expect(root.textContent).toContain('Push support · Send');
    expect(root.textContent).not.toContain('Notifications for one');
});

function fixture() {
    const doc = XmlUtils.parse('<root/>');
    const create = doc.createElementNS.bind(doc);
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
            checked: false, disabled: false, getClientRects: () => [],
            remove() { node.parentNode?.removeChild(node); },
            addEventListener(key: string, fn: EventListener) { listeners.set(key, fn); },
            removeEventListener(key: string) { listeners.delete(key); },
            dispatchEvent(event: Event) {
                Object.defineProperty(event, 'currentTarget', { value: node });
                listeners.get(event.type)?.call(node, event);
                return true;
            }
        });
    };
    root = doc.documentElement;
    Object.assign(globalThis, { document: { hidden: false, hasFocus: () => true } });
    const stop = new AbortController();
    const model = {} as AppModel;
    const file = { id: 'abc', name: 'Travel' } as FileModel;
    const client = { clientKey: 'private-prefix-0123456789', admission: 'one' } as AutofillLink;
    const permission = mock<AutofillHost['permission']>(async () => 'fill');
    const allows = mock(async () => true);
    const grant = mock(async () => {});
    const host = { identity: { publicKey: 'local-client' }, clients: [client], signal: stop.signal, permission, allows, grant } as unknown as AutofillHost;
    const props = { client, host, model, vaults: [{ file, owned: true }] };
    const click = (trusted: boolean) => act(async () => {
        const renew = Array.from(root.getElementsByTagName('button')).find(button =>
            button.textContent === 'Allow account suggestions');
        if (!renew) throw new Error('Missing renewal action');
        renew.dispatchEvent({ type: 'click', isTrusted: trusted } as Event);
    });
    return { file, client, host, model, props, permission, allows, grant, click, stop };
}

test('legacy fill remains checked and restricted until explicit renewal on the browser row', async () => {
    const { props, file, client, grant, click } = fixture();
    await act(() => render(h(Permissions, props), root));
    await act(() => Bun.sleep(0));
    expect(root.textContent).toContain('matching usernames, entry titles and vault names');
    expect(root.textContent).toContain('Fill only');
    expect((root.getElementsByTagName('input')[0] as HTMLInputElement).checked).toBe(true);
    expect(root.getElementsByTagName('button')[0].textContent).toBe('Allow account suggestions');
    await click(false);
    expect(grant).not.toHaveBeenCalled();
    await click(true);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledWith(file, client.admission, true, 'connect.lookup.v1');
});

test('the Vaults view shows the restricted suffix and stops a stale renewal', async () => {
    const { model, host, file, grant, click, stop } = fixture();
    await act(() => render(h(Permissions, { model, host, file }), root));
    await act(() => Bun.sleep(0));
    expect(root.textContent).toContain('Allow Autofill');
    const hint = root.getElementsByTagName('small')[0];
    expect(hint.hasAttribute('hidden')).toBe(true);
    expect(hint.textContent).toContain('Each fill requires approval.');
    expect(root.getElementsByTagName('fieldset')[0].getAttribute('aria-describedby')).toBe(hint.getAttribute('id'));
    expect(root.textContent).toContain('Connect browser · 0123456789');
    expect(root.textContent).not.toContain('private-prefix');
    stop.abort();
    await click(true);
    expect(grant).not.toHaveBeenCalled();
});

test('collapsed vaults summarize only verified browser access without exposing controls or client IDs', async () => {
    const { host, model, file, client, permission, grant, allows } = fixture();
    const pair = { ...host, clients: [client, { ...client, admission: 'two' }] };
    permission.mockResolvedValueOnce('connect.lookup.v1').mockResolvedValueOnce(undefined);
    const show = async (source: AutofillHost, readOnly = false) => {
        await act(() => render(h(Permissions, { model, file, host: source, compact: true, readOnly }), root));
        await act(() => Bun.sleep(0));
        expect(root.getElementsByTagName('input')).toHaveLength(0);
        expect(root.getElementsByTagName('button')).toHaveLength(0);
        expect(root.textContent).not.toContain('0123456789');
    };
    await show(pair);
    expect(root.textContent).toBe('Autofill · 1 of 2 browsers');
    await show(host);
    expect(root.textContent).toBe('Autofill · Fill only');
    permission.mockRejectedValueOnce(Error('offline'));
    await show(pair);
    expect(root.textContent).toContain('Could not check access');
    await show(host, true);
    expect(root.textContent).toBe('Autofill on this device · Available here');
    expect(allows).toHaveBeenCalledWith(file, client.admission, 'inspect');
    await show({ ...host, clients: [] });
    expect(root.textContent).toBe('');
    expect(grant).not.toHaveBeenCalled();
});

test('the directory distinguishes lookup, old fill, missing permission and failed checks', async () => {
    const { props, grant, permission } = fixture();
    permission.mockResolvedValueOnce('connect.lookup.v1').mockResolvedValueOnce('fill')
        .mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('offline'));
    const vaults = ['Travel', 'Older', 'New', 'Error'].map(name => ({ file: { id: name, name } as FileModel, owned: true }));
    await act(() => render(h(VaultSummary, { ...props, vaults }), root));
    await act(() => Bun.sleep(0));
    expect(root.textContent).toContain('Travel · Authorized');
    expect(root.textContent).toContain('Older · Fill only');
    expect(root.textContent).toContain('New · Not authorized');
    expect(root.textContent).toContain('Error · Could not check access');
    expect(grant).not.toHaveBeenCalled();
});

test('received copies are inspected without binding or granting access on either surface', async () => {
    const { props, model, host, file, client, allows, permission, grant } = fixture();
    const vaults = [{ file, owned: false }];
    await act(() => render(h('div', null,
        h(VaultSummary, { ...props, vaults }), h(Permissions, { ...props, vaults }),
        h(Permissions, { model, host, file, readOnly: true })), root));
    await act(() => Bun.sleep(0));
    expect(root.textContent).toContain('Travel · Available here');
    expect(root.textContent).toContain('Only the original owner of Travel');
    expect(root.getElementsByTagName('input')).toHaveLength(0);
    expect(root.getElementsByTagName('button')).toHaveLength(0);
    expect(allows).toHaveBeenCalledTimes(3);
    expect(allows).toHaveBeenCalledWith(file, client.admission, 'inspect');
    expect(permission).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
});

test('no open vaults prompts for unlock and makes no statement about closed vaults', async () => {
    const { props, permission, grant } = fixture();
    await act(() => render(h(VaultSummary, { ...props, vaults: [] }), root));
    expect(root.textContent).toContain('Unlock a vault');
    expect(root.textContent).not.toContain('Not authorized');
    expect(permission).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
});
