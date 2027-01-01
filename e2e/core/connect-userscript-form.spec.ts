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
let helpers: string, fields: string;
test.beforeAll(() => {
    const build = (file: string) => execFileSync('bun', ['build', '--target=browser',
        resolve(__dirname, '../../extensions/connect/client', file)], { encoding: 'utf8' });
    helpers = build('userscript/mesh/safe-form.ts');
    fields = build('autofill/form-targets.ts');
});

test.beforeEach(async ({ page }) => {
    await page.route('**/*', route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/helpers.js' || pathname === '/fields.js') {
            return route.fulfill({ contentType: 'text/javascript', body: pathname === '/helpers.js' ? helpers : fields });
        }
        if (pathname === '/login') return route.fulfill({ contentType: 'text/html', body: fixture });
        return route.abort();
    });
    await page.goto(site + '/login');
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

test('userscript rejects altered targets and destinations before writing', async ({ page }) => {
    for (const change of ['GET', 'missing method', 'target', 'base target', 'base URL', 'cross-origin',
        'same-site new path', 'downgrade', 'embedded credentials', 'form action override', 'external image',
        'method override', 'target override', 'new-password', 'OTP', 'extra password', 'prefilled',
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
