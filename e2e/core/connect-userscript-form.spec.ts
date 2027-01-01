import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';

const site = 'https://login.example.test';
const form = '<form id="login" method="POST" action="/sessions/create">' +
    '<input name="username" autocomplete="username"><input type="password" autocomplete="current-password">' +
    '<button>Sign in</button></form>';
const fixture = '<!doctype html><body>' + form + '</body>';

// Only local, in-memory routes. Exercise the real userscript form helpers
// with browser geometry and synchronous event handlers, never a login site.
let helpers: string, fields: string, profiles: string;
test.beforeAll(() => {
    const build = (file: string) => execFileSync('bun', ['build', '--target=browser',
        resolve(__dirname, '../../extensions/connect/client', file)], { encoding: 'utf8' });
    helpers = build('userscript/mesh/safe-form.ts');
    fields = build('autofill/form-targets.ts');
    profiles = build('mesh/profile-store.ts');
});

test.beforeEach(async ({ page }) => {
    await page.route('**/*', route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/profiles.js') return route.fulfill({ contentType: 'text/javascript', body: profiles });
        if (pathname === '/helpers.js' || pathname === '/fields.js') {
            return route.fulfill({ contentType: 'text/javascript', body: pathname === '/helpers.js' ? helpers : fields });
        }
        if (pathname === '/login') return route.fulfill({ contentType: 'text/html', body: fixture });
        return route.abort();
    });
    await page.goto(site + '/login');
});

test('browser pairing persists across sites without upgrading an existing site grant or reviving a forgotten key', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const path = '/profiles.js';
        const store = await import(path) as typeof import('../../extensions/connect/client/mesh/profile-store');
        const other = 'https://other.example.test';
        const scope = 'urn:keewebx:connect:sites:1';
        const fixture = async (origin: string) => ({
            keys: await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']),
            link: { origin, admission: crypto.randomUUID(), clientKey: crypto.randomUUID(),
                ownerKey: 'synthetic', networkId: 'synthetic', secret: 'synthetic' }
        });
        const [fixed, shared, replacement] = await Promise.all([fixture(location.origin), fixture(scope), fixture(scope)]);
        const denied = (op: Promise<unknown>) => op.then(() => false, () => true);
        await store.saveProfile(fixed);
        const fixedOnly = (await store.siteProfile(location.origin))?.link.clientKey === fixed.link.clientKey &&
            !(await store.siteProfile(other));
        await store.rememberSite(shared);
        const sharedKey = (await store.siteProfile(other))?.link.clientKey === shared.link.clientKey &&
            (await store.siteProfile(location.origin))?.link.clientKey === shared.link.clientKey;
        const duplicate = await denied(store.rememberSite(replacement));
        const reserved = await denied(store.siteProfile('https://beta.keewebx.app'));
        await store.forgetPairing(shared);
        const forgotten = await denied(store.checkPairing(shared)) && await denied(store.rememberSite(shared, [])) &&
            !(await store.siteProfile(other)) && (await store.siteProfile(location.origin))?.link.clientKey === fixed.link.clientKey;
        await store.rememberSite(replacement);
        const stale = await denied(store.forgetPairing(shared)) && await denied(store.rememberSite(shared, [])) &&
            (await store.siteProfile(other))?.link.clientKey === replacement.link.clientKey;
        return { fixedOnly, sharedKey, duplicate, reserved, forgotten, stale };
    });
    expect(result).toEqual({ fixedOnly: true, sharedKey: true, duplicate: true, reserved: true, forgotten: true, stale: true });
});

async function attempt(frame: Page | Frame, change: string) {
    return frame.evaluate(async change => {
        const helperPath = '/helpers.js', fieldsPath = '/fields.js';
        const { siteForm, writeLogin } = await import(helperPath) as typeof import('../../extensions/connect/client/userscript/mesh/safe-form');
        const { targets } = await import(fieldsPath) as typeof import('../../extensions/connect/client/autofill/form-targets');
        const page = location.href;
        const target = targets();
        const { user, password, userForm: form } = target;
        if (!user || !password || !form) throw Error('Missing fixture');
        let inputs = 0, passwords = 0, submissions = 0, leaked = false;
        for (const field of [user, password]) field.addEventListener('input', event => {
            inputs++;
            if (field === password) passwords++;
            if ((event as InputEvent).data !== null) leaked = true;
        });
        form.addEventListener('submit', e => { e.preventDefault(); submissions++; });
        const check = (name = '', value = '') => siteForm(target, page, name, value);
        const redirect = () => form.setAttribute('action', 'https://other.example.test/login');
        const append = (html: string) => document.body.insertAdjacentHTML('beforeend', html);
        let filled = false;
        try {
            if (change === 'valid') form.insertAdjacentHTML('beforeend', '<input type="hidden" name="action">');
            if (change === 'prefilled') user.value = 'someone-else';
            if (change === 'no action') form.removeAttribute('action');
            check();
            switch (change) {
                case 'GET': form.method = 'get'; break;
                case 'missing method': form.removeAttribute('method'); break;
                case 'target': form.target = '_blank'; break;
                case 'base target': append('<base target="_blank">'); break;
                case 'base URL': append('<base href="https://other.example.test/">'); break;
                case 'cross-origin': redirect(); break;
                case 'same-site new path': form.action = '/other'; break;
                case 'downgrade': form.action = 'http://login.example.test/sessions/create'; break;
                case 'embedded credentials': form.action = 'https://user@login.example.test/sessions/create'; break;
                case 'form action override': append('<button form="login" formaction="/send">Submit</button>'); break;
                case 'external image': append('<input type="image" form="login" formaction="https://other.example.test/">'); break;
                case 'method override': append('<button form="login" formmethod="get"></button>'); break;
                case 'target override': append('<input type="submit" form="login" formtarget="other">'); break;
                case 'new-password': password.autocomplete = 'new-password'; break;
                case 'OTP': append('<input form="login" autocomplete="one-time-code">'); break;
                case 'extra password': append('<input type="password">'); break;
                case 'second form': append('<form><input type="password"></form>'); break;
                case 'hidden in this form': form.insertAdjacentHTML('beforeend', '<input type="password" hidden>'); break;
                case 'hidden external': append('<form hidden><input form="login" type="password"></form>'); break;
                case 'hidden becomes visible': document.querySelector('form[hidden]')!.removeAttribute('hidden'); break;
                case 'partial overlay': {
                    const rect = password.getBoundingClientRect();
                    const mask = document.createElement('div');
                    mask.style.cssText = 'position:fixed;left:' + rect.left + 'px;top:' + rect.top +
                        'px;width:' + rect.width / 3 + 'px;height:' + rect.height + 'px';
                    document.body.append(mask);
                    break;
                }
                case 'replace': password.replaceWith(password.cloneNode()); break;
                case 'reassign': append('<form id="other"></form>'); password.setAttribute('form', 'other'); break;
                case 'transparent parent': form.style.opacity = '0'; break;
                case 'offscreen': user.style.transform = 'translateX(-2000px)'; break;
                case 'overlay': append('<div style="position:fixed;inset:0;z-index:10"></div>'); break;
                case 'URL': history.pushState(null, '', '/changed'); break;
                case 'input redirect': user.addEventListener('input', redirect); break;
                case 'password handler': password.addEventListener('change', redirect); break;
            }
            writeLogin(target, { username: 'demo', password: 'synthetic' }, check);
            filled = user.value === 'demo' && password.value === 'synthetic';
        } catch { /* Only aggregate test outcomes leave this document. */ }
        return { filled, inputs, passwords, leaked, submissions,
            unchanged: user.value === (change === 'prefilled' ? 'someone-else' : '') && password.value === '' };
    }, change);
}

const blocked = { filled: false, inputs: 0, passwords: 0, leaked: false, submissions: 0, unchanged: true };
for (const change of ['valid', 'no action']) {
    test('userscript fills a same-origin POST once without auto-submit · ' + change, async ({ page }) => {
        expect(await attempt(page, change)).toEqual({ ...blocked, filled: true, inputs: 2, passwords: 1, unchanged: false });
    });
}

test('plain POST with labels, a field badge and an inactive form stays pinned to the visible login', async ({ page }) => {
    await page.setContent(`
        <form hidden><input name="user"><input type="password"></form>
        <form name="login" id="login" action="/authenticate" method="post">
            <div><label for="username">Username</label><input type="text" name="username" id="username"></div>
            <div><label for="password">Password</label><input type="password" name="password" id="password" style="width:400px"></div>
            <button type="submit">Login</button>
        </form>`);
    await page.evaluate(() => {
        const rect = document.querySelector('#password')!.getBoundingClientRect();
        const badge = document.createElement('span');
        badge.style.cssText = 'position:fixed;left:' + (rect.left + rect.width / 2 - 14) +
            'px;top:' + rect.top + 'px;width:28px;height:32px';
        document.body.append(badge);
    });
    expect(await attempt(page, 'hidden becomes visible')).toEqual(blocked);
    await page.locator('form').first().evaluate(form => form.setAttribute('hidden', ''));
    expect(await attempt(page, 'plain')).toEqual({ ...blocked, filled: true, inputs: 2, passwords: 1, unchanged: false });
    await expect(page.locator('form[hidden] input[type=password]')).toHaveValue('');
});

// A JavaScript login panel can share the document with an unrelated search box.
const panel = `<input type="text" id="search" placeholder="搜索">
    <div id="panel">
        <div><label for="username">用户名</label><input type="text" id="username" placeholder="用户名"></div>
        <div><label for="password">密码</label><input type="password" id="password" placeholder="密码"></div>
        <div><button>登录</button></div>
        <div><button type="button" role="checkbox" aria-checked="true"></button>
            <input type="checkbox" tabindex="-1" aria-hidden="true" checked><label>我已阅读且同意</label></div>
    </div>`;

async function attemptPanel(page: Page, change: string) {
    await page.setContent(panel);
    return page.evaluate(async change => {
        const helperPath = '/helpers.js', fieldsPath = '/fields.js';
        const { siteForm, writeLogin } = await import(helperPath) as typeof import('../../extensions/connect/client/userscript/mesh/safe-form');
        const { targets } = await import(fieldsPath) as typeof import('../../extensions/connect/client/autofill/form-targets');
        const panel = document.querySelector<HTMLElement>('#panel')!;
        const button = panel.querySelector('button')!;
        const user = panel.querySelector<HTMLInputElement>('#username')!;
        const password = panel.querySelector<HTMLInputElement>('#password')!;
        const search = document.querySelector<HTMLInputElement>('#search')!;
        let clicks = 0, inputs = 0, filled = false;
        button.onclick = () => { clicks++; };
        for (const field of [search, user, password]) field.oninput = () => { inputs++; };

        switch (change) {
            case 'ambiguous': panel.insertAdjacentHTML('afterbegin', '<input autocomplete="username">'); break;
            case 'extra password': panel.insertAdjacentHTML('beforeend', '<input type="password">'); break;
            case 'OTP': panel.insertAdjacentHTML('beforeend', '<input autocomplete="one-time-code">'); break;
            case 'hidden username': user.hidden = true; break;
            case 'hidden action': button.hidden = true; break;
            case 'no action': button.remove(); break;
            case 'second submit': panel.insertAdjacentHTML('beforeend', '<button type="submit">注册</button>'); break;
            case 'form override': button.setAttribute('formaction', 'https://other.example.test/login'); break;
            case 'unresolved form': password.setAttribute('form', 'missing'); break;
            case 'GET': {
                const form = document.createElement('form');
                form.method = 'get';
                panel.replaceWith(form);
                form.append(panel);
                break;
            }
        }
        try {
            const target = targets();
            const url = location.href;
            const check = (name = '', value = '') => siteForm(target, url, name, value);
            check();
            switch (change) {
                case 'replace action': button.replaceWith(button.cloneNode(true)); break;
                case 'register': button.textContent = '注册'; break;
                case 'replace password': password.replaceWith(password.cloneNode()); break;
                case 'input mutation': user.addEventListener('input', () => button.remove()); break;
            }
            writeLogin(target, { username: 'demo', password: 'synthetic' }, check);
            filled = user.value === 'demo' && password.value === 'synthetic';
        } catch { /* Do not return field contents to the test runner. */ }
        return { filled, clicks, inputs, searchEmpty: !search.value,
            consentUnchanged: panel.querySelector<HTMLInputElement>('input[type=checkbox]')!.checked,
            empty: !user.value && !password.value &&
                [...document.querySelectorAll<HTMLInputElement>('input:not([type=checkbox])')].every(field => !field.value) };
    }, change);
}

test('userscript fills only the labeled JavaScript login without clicking its button', async ({ page }) => {
    expect(await attemptPanel(page, 'valid')).toEqual({
        filled: true, clicks: 0, inputs: 2, searchEmpty: true, consentUnchanged: true, empty: false
    });
});

test('userscript refuses ambiguous, redirected and changed JavaScript logins', async ({ page }) => {
    const rejected = { filled: false, clicks: 0, inputs: 0, searchEmpty: true, consentUnchanged: true, empty: true };
    for (const change of ['ambiguous', 'extra password', 'OTP', 'hidden username', 'hidden action', 'no action',
        'form override', 'unresolved form', 'GET', 'replace action', 'register', 'replace password', 'second submit']) {
        expect(await attemptPanel(page, change), change).toEqual(rejected);
    }
    expect(await attemptPanel(page, 'input mutation')).toEqual({ ...rejected, inputs: 1 });
});

test('userscript rejects altered targets and destinations before writing', async ({ page }) => {
    for (const change of ['GET', 'missing method', 'target', 'base target', 'base URL', 'cross-origin',
        'same-site new path', 'downgrade', 'embedded credentials', 'form action override', 'external image',
        'method override', 'target override', 'new-password', 'OTP', 'extra password', 'prefilled',
        'second form', 'hidden in this form', 'hidden external', 'partial overlay',
        'replace', 'reassign', 'transparent parent', 'offscreen', 'overlay', 'URL']) {
        await page.goto(site + '/login');
        expect(await attempt(page, change), change).toEqual(blocked);
    }
});

test('userscript rolls back unchanged writes if event handlers alter the destination', async ({ page }) => {
    expect(await attempt(page, 'input redirect')).toEqual({ ...blocked, inputs: 1 });
    await page.reload();
    expect(await attempt(page, 'password handler')).toEqual({ ...blocked, inputs: 2, passwords: 1 });
});

test('userscript refuses a child frame and an insecure document', async ({ page }) => {
    const loaded = page.waitForEvent('framenavigated', frame => frame.parentFrame() !== null && frame.url() === site + '/login');
    await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.src = '/login';
        document.body.append(frame);
    });
    const frame = await loaded;
    await frame.waitForLoadState();
    expect(await attempt(frame, 'frame')).toEqual(blocked);
    await page.goto('http://login.example.test/login');
    expect(await attempt(page, 'insecure')).toEqual(blocked);
});
