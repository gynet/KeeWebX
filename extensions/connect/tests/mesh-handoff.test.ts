import { beforeAll, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { buildInstaller } from '../client/userscript/mesh/build';

const login = 'https://login.keewebx.test:35417';
const companion = 'https://client.keewebx.test:35417';
const entry = { username: 'synthetic', password: 'fixture-only' };
let script: string;
beforeAll(async () => { script = await buildInstaller(login, companion); });

// Simulate only the two inputs and the browser/manager callbacks used by the
// installed script. The Firefox regression separately exercises real events.
function page(href = login + '/', world = 'content') {
    const tickets = new Map<string, unknown>();
    const GM = {
        async getValue(key: string) { return tickets.get(key); },
        async setValue(key: string, value: unknown) { tickets.set(key, value); },
        async deleteValue(key: string) { tickets.delete(key); }
    };
    const receipts: unknown[] = [];
    let opened = false;
    let attached = false;
    let click!: (event: object) => void;
    let message!: (event: object) => void;
    const popup = {
        closed: false, location: { replace: (url: string) => { expect(url).toBe(companion + '/'); } },
        postMessage() { attached = true; }
    };
    const browser = {
        isSecureContext: true,
        addEventListener(name: string, listener: (event: object) => void) {
            if (name === 'message') message = listener;
        },
        open() { opened = true; return popup; }
    };
    Object.assign(browser, { top: browser });
    const form = {
        action: login + '/', method: 'post', target: '', elements: [] as Input[],
        querySelectorAll() { return this.elements; }
    };
    const overrides: Input[] = [];
    const document = {
        body: { append() {} },
        createElement: (tag: string) => tag === 'button' ? button : status,
        querySelector: () => null,
        querySelectorAll: (selector: string) => selector.includes('formaction') ? overrides : [password]
    };
    class Input {
        readonly tagName = 'INPUT';
        readonly ownerDocument = document;
        readonly isConnected = true;
        form = form;
        value = '';
        oninput?: () => void;
        constructor(readonly type: string) {}
        matches() { return false; }
        getClientRects() { return [1]; }
        closest() { return null; }
        dispatchEvent(event: Event) { if (event.type === 'input') this.oninput?.(); }
    }
    const user = new Input('text');
    const password = new Input('password');
    form.elements.push(user, password);
    const button = {
        textContent: '', isConnected: true,
        addEventListener(_name: string, listener: typeof click) { click = listener; }
    };
    const status = { textContent: '', setAttribute() {} };
    const port = { onmessage: undefined as ((event: object) => void) | undefined,
        postMessage: (data: unknown) => receipts.push(data), close() {} };
    const location = new URL(href);
    runInNewContext(script, {
        GM, GM_info: { injectInto: world }, document, window: browser, location, URL, crypto, performance,
        setTimeout, clearTimeout, setInterval, clearInterval, AbortController, HTMLInputElement: Input,
        HTMLButtonElement: class {}, Event, InputEvent: Event, getComputedStyle: () => ({ visibility: 'visible' }),
        MutationObserver: class { observe() {} disconnect() {} },
        MessageChannel: class { port1 = port; port2 = { close() {} }; }
    });
    return {
        tickets, receipts, form, button, status, location, user, password, popup,
        get opened() { return opened; }, get attached() { return attached; },
        addOverride() { overrides.push(new Input('image')); },
        async click(isTrusted = true) { click({ isTrusted, target: button, preventDefault() {} }); await Promise.resolve(); },
        ready(trusted = true) {
            message({ isTrusted: trusted, origin: companion, source: popup, data: 'kwx-lab/2/ready', ports: [] });
        },
        deliver(value: unknown = entry) { port.onmessage!({ data: value }); }
    };
}

test('the script needs an isolated manager, exact origin, port and root URL', () => {
    for (const url of [login, login + '/other', login + '/?redirect', login + '/#redirect', 'https://login.keewebx.test/']) {
        const p = page(url, url === login ? 'page' : 'content');
        expect(p.button.textContent).toBe('');
    }
});

test('the restricted form refuses unsafe destinations before opening a popup', async () => {
    for (const edit of ['non-post', 'target', 'path', 'external submitter', 'nonempty']) {
        const p = page();
        if (edit === 'non-post') p.form.method = 'get';
        if (edit === 'target') p.form.target = '_blank';
        if (edit === 'path') p.form.action += 'other';
        if (edit === 'external submitter') p.addOverride();
        if (edit === 'nonempty') p.user.value = 'somebody';
        await p.click();
        expect(p.opened).toBe(false);
        expect(p.button.textContent).toBe('Not filled · Try again');
    }
});

test('the private receipt follows both writes and no credentials enter manager storage or status text', async () => {
    const p = page();
    await p.click(false);
    expect(p.opened).toBe(false);
    await p.click();
    expect(p.tickets.size).toBe(1);
    expect(Object.keys([...p.tickets.values()][0] as object).sort()).toEqual(['proof', 'until']);
    p.ready(false);
    expect(p.attached).toBe(false);
    p.ready();
    expect(p.attached).toBe(true);
    p.deliver();
    expect(p.user.value).toBe(entry.username);
    expect(p.password.value).toBe(entry.password);
    expect(p.receipts).toEqual(['kwx-lab/2/filled']);
    await Promise.resolve();
    expect(p.tickets.size).toBe(0);
    for (const value of Object.values(entry)) expect(p.button.textContent + p.status.textContent).not.toContain(value);
});

for (const edit of ['cancel', 'closed', 'target', 'submitter', 'location', 'extra field', 'late edit']) {
    test(edit + ' during handoff prevents password release and a success receipt', async () => {
        const p = page();
        await p.click();
        p.ready();
        if (edit === 'cancel') await p.click();
        if (edit === 'closed') p.popup.closed = true;
        if (edit === 'target') p.user.oninput = () => { p.form.target = 'other-window'; };
        if (edit === 'submitter') p.user.oninput = () => { p.addOverride(); };
        if (edit === 'location') p.location.hash = 'elsewhere';
        if (edit === 'late edit') p.password.oninput = () => { p.user.value = 'different'; };
        p.deliver(edit === 'extra field' ? { ...entry, scope: 'different' } : entry);
        expect(p.user.value).toBe(edit === 'late edit' ? 'different' : '');
        expect(p.password.value).toBe('');
        expect(p.receipts).toEqual(['kwx-lab/2/cancel']);
        await Promise.resolve();
        expect(p.tickets.size).toBe(0);
    });
}

test('the isolated popup consumes a matching ticket once even with concurrent messages', async () => {
    const id = crypto.randomUUID();
    const proof = crypto.randomUUID();
    const until = Date.now() + 30_000;
    const accepted: unknown[] = [];
    const announcements: unknown[] = [];
    const opener = { closed: false, postMessage(data: unknown) { announcements.push(data); } };
    let loaded!: (event: object) => void;
    let message!: (event: object) => void;
    let consumed = 0;
    const browser = {
        opener, isSecureContext: true,
        addEventListener(name: string, listener: (event: object) => void) {
            if (name === 'load') loaded = listener;
            if (name === 'message') message = listener;
        },
        postMessage(data: unknown, origin: string, ports: unknown[]) {
            accepted.push({ data, origin, ports });
        }
    };
    Object.assign(browser, { top: browser });
    const GM = {
        async getValue(key: string) { if (key === 'connect-lab-' + id) return { proof, until }; },
        async setValue() { throw Error('Unexpected ticket creation'); },
        async deleteValue() { consumed++; }
    };
    runInNewContext(script, { window: browser, document: { readyState: 'interactive' }, GM, GM_info: { injectInto: 'content' },
        URL, location: new URL(companion), AbortController, setTimeout, clearTimeout });
    expect(announcements).toEqual([]);
    loaded({});
    expect(announcements).toEqual(['kwx-lab/2/ready']);
    const data = { kind: 'kwx-lab/2/attach', id, proof };
    const send = (changes = {}) => message({ isTrusted: true, source: opener, origin: login, ports: [1], data, ...changes });
    send({ isTrusted: false });
    send({ origin: companion });
    send({ source: {} });
    send({ ports: [1, 2] });
    send({ data: { ...data, proof: crypto.randomUUID() } });
    send({ data: { ...data, extra: 'ignored' } });
    await Promise.resolve();
    expect(consumed).toBe(0);
    send();
    send({ ports: [2] });
    await Bun.sleep(0);
    expect(consumed).toBe(1);
    expect(accepted).toEqual([{ data: { kind: 'kwx-lab/2/accepted', origin: login, until }, origin: companion, ports: [1] }]);
});
