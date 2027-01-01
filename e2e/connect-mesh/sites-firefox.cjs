// End-to-end test for the site userscript with a real Violentmonkey install.
// All three sites, WebRTC peers and discovery traffic are local to this run.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, writeFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { Builder, By, Key, until } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');

async function main() {
    const { KX_VM_XPI, KX_FIREFOX, KX_GECKODRIVER, KX_SITES_SCREENSHOTS } = process.env;
    assert(KX_VM_XPI && KX_FIREFOX && KX_GECKODRIVER, 'Set KX_VM_XPI, KX_FIREFOX and KX_GECKODRIVER');
    const lab = spawn('bun', [resolve(__dirname, 'sites-lab.ts')], { stdio: ['ignore', 'pipe', 'inherit'] });
    let driver;
    try {
        const lines = createInterface({ input: lab.stdout });
        const [line] = await Promise.race([once(lines, 'line'), once(lab, 'exit').then(() => { throw Error('Lab stopped'); })]);
        const { login, client, provider, hosts } = JSON.parse(line);
        const options = new firefox.Options().setBinary(KX_FIREFOX).addArguments('-headless')
            .setAcceptInsecureCerts(true).setPageLoadStrategy('eager')
            .setPreference('intl.locale.requested', 'en-US').setPreference('network.dns.localDomains', hosts.join(','))
            .setPreference('network.proxy.type', 1).setPreference('network.proxy.http', '127.0.0.1')
            .setPreference('network.proxy.http_port', 1).setPreference('network.proxy.ssl', '127.0.0.1')
            .setPreference('network.proxy.ssl_port', 1).setPreference('network.proxy.no_proxies_on', hosts.join(','))
            .setPreference('extensions.update.enabled', false).setPreference('signon.rememberSignons', false);
        driver = await new Builder().forBrowser('firefox').setFirefoxOptions(options)
            .setFirefoxService(new firefox.ServiceBuilder(KX_GECKODRIVER)).build();
        await driver.manage().setTimeouts({ pageLoad: 12000, script: 5000 });
        const switchTo = handle => driver.switchTo().window(handle);
        async function capture(name) {
            if (!KX_SITES_SCREENSHOTS) return;
            assert(await driver.executeScript(`
                return !document.querySelector('img[src], code:not(:empty)') &&
                    [...document.querySelectorAll('input')].every(input =>
                        !input.value || (input.type === 'checkbox' && input.id === 'allow-relay' && input.value === 'on'));
            `), 'Do not capture pairing or filled fields');
            await mkdir(KX_SITES_SCREENSHOTS, { recursive: true });
            await writeFile(resolve(KX_SITES_SCREENSHOTS, name + '.png'), await driver.takeScreenshot(), 'base64');
        }
        const find = selector => driver.wait(until.elementLocated(By.css(selector)), 10000);
        const visible = async selector => driver.wait(until.elementIsVisible(await find(selector)), 18000, selector);
        const click = async selector => {
            const button = await visible(selector);
            await driver.wait(until.elementIsEnabled(button), 6000);
            await button.click();
        };
        async function openWindow(trigger, url) {
            const before = new Set(await driver.getAllWindowHandles());
            await trigger();
            const handle = await driver.wait(async () =>
                (await driver.getAllWindowHandles()).find(id => !before.has(id)), 12000, 'Expected a new window');
            await switchTo(handle);
            await driver.wait(async () => (await driver.getCurrentUrl()).startsWith(url), 12000, 'Unexpected window');
            return handle;
        }
        async function status(expected) {
            const node = await find('#status');
            await driver.wait(async () => expected.test(await node.getText()), 24000)
                .catch(async () => { throw Error('Expected ' + expected + ', observed ' + await node.getText()); });
        }

        await driver.installAddon(KX_VM_XPI, false);
        await driver.sleep(1400);
        const form = await driver.getWindowHandle();
        await driver.get(login + '/install');
        await openWindow(() => click('#install'), 'moz-extension://');
        const install = await driver.wait(until.elementLocated(By.xpath("//button[normalize-space(.)='Install']")), 12000);
        await driver.wait(until.elementIsEnabled(install), 10000);
        await install.click();
        await driver.wait(until.elementTextContains(await find('body'), 'Script installed'), 6000);
        console.log('PASS Firefox: temporary profile and real Violentmonkey userscript install');

        // Use a separate window so switching to the owner does not hide the login page.
        await switchTo(form);
        await driver.switchTo().newWindow('window');
        const owner = await driver.getWindowHandle();
        await driver.get(provider + '/');
        await driver.wait(() => driver.executeScript('return !!window.siteOwner'), 10000);
        const reads = () => driver.executeScript('return siteOwner.reads()');
        const empty = () => driver.executeScript(`
            return !document.querySelector('#username').value && !document.querySelector('#password').value
                && !window.submitted && !window.writes;
        `);

        async function openPicker(first = false) {
            await switchTo(form);
            await driver.get(login + '/signin');
            const action = await visible('#kwx-connect');
            if (first) await capture('keewebx-sites-login');
            const before = await driver.getAllWindowHandles();
            await driver.executeScript(`
                // Count the public readiness marker. Never copy message contents out of the page.
                const origin = arguments[1];
                window.markers = 0;
                window.clean = true;
                window.addEventListener('message', event => {
                    if (event.origin !== origin) return;
                    window.markers++;
                    window.clean &&= event.data === 'keewebx/site/1/ready' && !event.ports.length;
                });
                window.writes = 0;
                document.querySelector('#login').addEventListener('input', event => {
                    window.writes++;
                    window.clean &&= event.data === null;
                });
                document.querySelector('#login').addEventListener('submit', event => {
                    event.preventDefault();
                    window.submitted = true;
                });
                arguments[0].click();
            `, action, client);
            assert.deepEqual(await driver.getAllWindowHandles(), before, 'Ignore untrusted clicks');
            assert(await empty());
            const popup = await openWindow(() => action.click(), client + '/connect/fill.html');
            await driver.wait(until.elementTextIs(await find('#site'), login), 8000, 'Wrong requesting origin');
            return popup;
        }

        const first = await openPicker(true);
        await click('#pair');
        const image = await visible('#qr');
        await driver.wait(() => driver.executeScript('return arguments[0].complete && arguments[0].naturalWidth > 0', image), 6000);
        await driver.executeScript('arguments[0].scrollIntoView({ block: "center" })', image);
        // Transfer displayed pixels only. Both peers run the real signed pairing flow.
        const pixels = await image.takeScreenshot();
        await switchTo(owner);
        await driver.executeScript('void siteOwner.run(arguments[0]).catch(() => {})', 'data:image/png;base64,' + pixels);
        const code = (await (await visible('#compare')).getText()).replace(/\s/g, '');
        assert(code);
        await switchTo(first);
        assert((await (await visible('code')).getText()).replace(/\s/g, '') === code, 'Comparison codes differ');
        assert(!(await image.isDisplayed()));
        await switchTo(owner);
        await click('#accept');
        await switchTo(first);
        await click('#yes');
        await switchTo(owner);
        await driver.wait(until.elementTextIs(await find('output'), 'Ready'), 12000, 'Provider unavailable');
        await switchTo(first);
        await click('#search');
        console.log('PASS Firefox: trusted site action and two-sided QR pairing');

        for (const decision of ['approve', 'deny', 'revoke']) {
            const popup = decision === 'approve' ? first : await openPicker();
            await status(/^Choose one login\./);
            if (decision === 'approve') await capture('keewebx-sites-picker');
            // Return only a boolean, never a key, pairing record or account.
            assert(await driver.executeAsyncScript(`
                const site = arguments[0], done = arguments[1];
                const open = indexedDB.open('keewebx-connect-companion');
                open.onsuccess = () => {
                    const db = open.result;
                    const request = db.transaction('members').objectStore('members').get(site);
                    request.onsuccess = () => {
                        db.close();
                        const profile = request.result;
                        done(profile?.link.origin === site && profile.keys.privateKey instanceof CryptoKey &&
                            !profile.keys.privateKey.extractable &&
                            !/demo@example|demo-only-123|provider-only-demo-field/.test(JSON.stringify(profile)));
                    };
                };
            `, login), 'Store a non-exportable key and no account data on the companion origin');
            assert(await driver.executeScript(`
                const choices = document.querySelector('#choices');
                return document.activeElement === choices && !choices.shadowRoot;
            `), 'The closed account picker should focus the first choice');
            await driver.actions().sendKeys(Key.ENTER).perform();
            await status(/^Approve on /);
            await switchTo(owner);
            await visible('#approve');
            assert.equal(await (await find('#account')).getText(), 'demo@example.test · Demo login · Connect lab');
            const previous = decision === 'approve' ? 0 : 1;
            assert.equal(await reads(), previous, 'Keep password protected until approval');
            await switchTo(form);
            assert(await empty());
            assert(await driver.executeScript(`
                const content = document.body.innerText.replace(document.querySelector('h1').innerText, '');
                return !/demo@example|Demo login|Connect lab|demo-only-123/.test(content)
                    && typeof window.GM === 'undefined';
            `), 'No account metadata on the destination before approval');
            await switchTo(owner);
            await click('#' + decision);
            if (decision === 'revoke') {
                await driver.wait(until.elementIsNotVisible(await find('#approval')), 6000);
                assert.equal(await (await find('output')).getText(), 'Revoked');
            }
            await switchTo(popup);
            await status(decision === 'approve' ? /^Filled\./ : /^Request (declined|ended)/);
            await switchTo(owner);
            assert.equal(await reads(), 1, 'Decline and revoke must never read a password');
            await switchTo(form);
            assert.equal(await driver.getCurrentUrl(), login + '/signin');
            assert(await driver.executeAsyncScript(`
                const done = arguments[0];
                indexedDB.databases().then(dbs => done(window.clean && window.markers === 1 &&
                    !dbs.length && !localStorage.length && !sessionStorage.length));
            `), 'No private message payload, port or saved state on the login origin');
            if (decision === 'approve') {
                assert(await driver.executeScript(`
                    return document.querySelector('#username').value === 'demo@example.test'
                        && document.querySelector('#password').value === 'demo-only-123'
                        && window.writes === 2 && !window.submitted;
                `), 'Fill both fields once and never submit');
            } else assert(await empty(), 'Denied or revoked requests must not fill');
            await switchTo(popup);
            await driver.close();
            console.log('PASS Firefox + Violentmonkey: ' + decision);
            if (decision === 'approve') {
                // The launcher still opens when a site cannot be filled. A paired client must stop before lookup.
                await switchTo(form);
                await driver.get(login + '/signin');
                await driver.executeScript("document.querySelector('#login').action = arguments[0]", provider + '/session');
                await openWindow(() => click('#kwx-connect'), client + '/connect/fill.html');
                await status(/^Login form unavailable/);
                await driver.close();
                await switchTo(form);
                assert(await empty());
                await switchTo(owner);
                assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
                console.log('PASS Firefox + Violentmonkey: unsafe form rejected without approval');
            }
        }
    } finally {
        try { if (driver) await driver.quit(); } finally { lab.kill(); }
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
