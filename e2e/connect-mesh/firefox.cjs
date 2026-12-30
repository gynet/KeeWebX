// Real-manager local regression. Supply a local Mozilla-signed Violentmonkey
// XPI, Firefox binary and geckodriver. Selenium creates a disposable profile.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { resolve } = require('node:path');
const { Builder, By, until } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');

async function main() {
    const { KX_VM_XPI, KX_FIREFOX, KX_GECKODRIVER } = process.env;
    assert(KX_VM_XPI && KX_FIREFOX && KX_GECKODRIVER, 'Set KX_VM_XPI, KX_FIREFOX and KX_GECKODRIVER');
    const lab = spawn('bun', [resolve(__dirname, 'lab.ts')], { stdio: ['ignore', 'pipe', 'inherit'] });
    let driver;
    try {
        const lines = createInterface({ input: lab.stdout });
        const [line] = await Promise.race([once(lines, 'line'), once(lab, 'exit').then(() => { throw Error('Lab stopped'); })]);
        const { login, provider, client, member, hosts } = JSON.parse(line);
        const interactive = process.argv.includes('--demo');
        const options = new firefox.Options().setBinary(KX_FIREFOX)
            .setAcceptInsecureCerts(true).setPageLoadStrategy('eager')
            .setPreference('intl.locale.requested', 'en-US').setPreference('network.dns.localDomains', hosts.join(','))
            .setPreference('network.proxy.type', 1).setPreference('network.proxy.http', '127.0.0.1')
            .setPreference('network.proxy.http_port', 1).setPreference('network.proxy.ssl', '127.0.0.1')
            .setPreference('network.proxy.ssl_port', 1).setPreference('network.proxy.no_proxies_on', hosts.join(','))
            .setPreference('extensions.update.enabled', false)
            .setPreference('signon.rememberSignons', false);
        if (!interactive) options.addArguments('-headless');
        const service = new firefox.ServiceBuilder(KX_GECKODRIVER);
        driver = await new Builder().forBrowser('firefox').setFirefoxOptions(options).setFirefoxService(service).build();
        await driver.manage().setTimeouts({ pageLoad: 12000, script: 5000 });
        const active = () => driver.getWindowHandle();
        const switchTo = handle => driver.switchTo().window(handle);
        const find = selector => driver.wait(until.elementLocated(By.css(selector)), 10000);
        const newTab = async url => {
            await driver.switchTo().newWindow('tab');
            await driver.get(url);
            return active();
        };
        async function otherWindow(prefix) {
            return driver.wait(async () => {
                for (const handle of await driver.getAllWindowHandles()) {
                    await switchTo(handle);
                    const url = await driver.getCurrentUrl();
                    if (prefix === client + '/' ? url === prefix : url.startsWith(prefix)) return handle;
                }
            }, 12000);
        }
        await driver.installAddon(KX_VM_XPI, false);
        await driver.sleep(1400);
        const form = await active();
        await driver.get(login + '/install');
        await (await find('a')).click();
        await otherWindow('moz-extension://');
        const install = await driver.wait(until.elementLocated(By.xpath("//button[normalize-space(.)='Install']")), 12000);
        await driver.wait(until.elementIsEnabled(install), 10000);
        await install.click();
        await driver.wait(async () => (await driver.findElement(By.css('body')).getText()).includes('Script installed'), 6000);
        console.log('Installed local lab userscript');
        if (interactive) {
            await switchTo(form);
            await driver.get(login);
            await find('button');
            await newTab(client + '/join');
            await newTab(provider);
            console.log('Invite the client, paste the invitation in Connect client and compare the site and code in both tabs.');
            console.log('Click Fill with KeeWebX (Beta), switch to App approval, then return to Demo login.');
            console.log('Press Enter to close the temporary profile. It closes automatically in four minutes.');
            const terminal = createInterface({ input: process.stdin });
            const limit = setTimeout(() => terminal.close(), 240000);
            terminal.once('line', () => terminal.close());
            try {
                await once(terminal, 'close');
            } finally {
                clearTimeout(limit);
                // A still-open parent pipe must not hold this CLI open after Enter.
                process.stdin.destroy();
            }
            return;
        }
        async function expectStatus(css, expected) {
            const element = await find(css);
            await driver.wait(async () => (await element.getText()) === expected, 24000)
                .catch(async () => { throw Error('Expected ' + expected + ', observed ' + await element.getText()); });
        }
        // A cross-origin destination must not even open the companion.
        await switchTo(form);
        await driver.get(login);
        const initial = await driver.getAllWindowHandles();
        const button = await find('button');
        await driver.executeScript("document.querySelector('form').action = 'https://different.example/'");
        await button.click();
        await expectStatus('button', 'Not filled · Try again');
        assert.equal((await driver.getAllWindowHandles()).length, initial.length);
        console.log('PASS Firefox + Violentmonkey: reject a different form origin');
        let app;
        const click = async id => (await find('#' + id)).click();
        async function enroll(delegated = false) {
            await switchTo(app);
            await expectStatus('output', 'Vault unlocked');
            assert.equal(await (await find('#site')).getText(), login);
            await click('invite');
            const invitation = await find('textarea');
            await driver.wait(until.elementIsVisible(invitation), 5000);
            const text = await invitation.getAttribute('value');
            assert(text.length > 0);
            const clientTab = await newTab(client + '/join');
            assert.equal(await (await find('#site')).getText(), login);
            await driver.executeScript('document.querySelector("textarea").value = arguments[0]', text);
            await click('join');
            await expectStatus('output', 'Compare both codes');
            const code = await (await find('code')).getText();
            assert(code.length > 0);
            await switchTo(app);
            await expectStatus('output', 'Compare both codes');
            assert.equal(await (await find('code')).getText(), code);
            await click('matches');
            await switchTo(clientTab);
            await click('matches');
            await expectStatus('output', 'Paired');
            assert(await driver.executeAsyncScript(`
                const done = arguments[0];
                const open = indexedDB.open('keewebx-connect-companion');
                open.onsuccess = () => {
                    const db = open.result;
                    const read = db.transaction('members').objectStore('members').get(document.querySelector('#site').textContent);
                    read.onsuccess = () => {
                        const member = read.result;
                        done(db.objectStoreNames.length === 1 && member.keys.privateKey.extractable === false &&
                            Object.keys(member).sort().join(',') === 'keys,link');
                        db.close();
                    };
                };`));
            if (!delegated) await driver.close();
            await switchTo(app);
            await expectStatus('output', delegated ? 'Ready to delegate' : 'Listening');
            console.log('PASS Firefox + Violentmonkey: two-sided Mesh pairing and isolated client key');
            return clientTab;
        }
        async function attempt(name) {
            await switchTo(app);
            if (await (await find('#listen')).isEnabled()) await click('listen');
            await expectStatus('output', 'Listening');
            await switchTo(form);
            await driver.get(login);
            const fill = await find('button');
            // Only a real user gesture may open the companion.
            await driver.executeScript("document.querySelector('button').click()");
            assert.equal(await fill.getText(), 'Fill with KeeWebX (Beta)');
            await fill.click();
            const popup = await otherWindow(client + '/');
            const output = await find('output');
            await driver.wait(async () => (await output.getText()) !== 'Checking request', 9000);
            await switchTo(app);
            await driver.wait(until.elementIsVisible(await find('#allow')), 18000);
            assert.equal(await (await find('strong')).getText(), login);
            assert.equal(await (await find('span')).getText(), 'demo@example.test');
            await switchTo(form);
            const empty = "return [...document.querySelectorAll('input')].every(input => !input.value)";
            assert(await driver.executeScript(empty));
            if (name === 'replace') {
                await driver.executeScript(`document.querySelector('input').addEventListener('input', () => {
                    const password = document.querySelector('[type=password]');
                    password.replaceWith(password.cloneNode());
                }, { once: true })`);
            }
            if (name === 'switch') {
                await driver.executeScript(`document.querySelector('input').addEventListener('input', event => {
                    event.target.value = 'different@example.test';
                }, { once: true })`);
            }
            if (name === 'navigate') {
                await driver.navigate().refresh();
                await find('button');
            }
            await switchTo(app);
            if (name === 'edit') await (await find('#edit')).click();
            if (name === 'leave') {
                await click('leave');
                await expectStatus('output', 'Mesh exit recorded');
            }
            if (name === 'navigate') {
                await expectStatus('output', 'Request ended');
            } else {
                await (await find('#' + (['lock', 'revoke', 'deny'].includes(name) ? name : 'allow'))).click();
                const expected = name === 'lock' ? 'Locked' : name === 'revoke' ? 'Revoked' :
                    name === 'leave' ? 'Request ended' : ['deny', 'edit'].includes(name) ? 'Denied' : 'Delivered to client';
                await expectStatus('output', expected);
                if (name === 'lock' || name === 'revoke') {
                    assert(!(await (await find('#allow')).isDisplayed()));
                    assert(!(await (await find('#listen')).isEnabled()));
                }
            }
            await switchTo(form);
            if (name !== 'navigate') await expectStatus('button', name === 'allow' ? 'Filled · Review before signing in' : 'Not filled · Try again');
            if (name === 'allow') {
                assert(await driver.executeScript(`return document.querySelector('[type=password]').value==='demo-only-123'
                    && document.querySelector('input').value==='demo@example.test' && typeof window.GM==='undefined'`));
            } else if (name === 'replace' || name === 'switch') {
                assert(await driver.executeScript("return !document.querySelector('[type=password]').value"));
            } else assert(await driver.executeScript(empty));
            await switchTo(popup);
            await driver.close();
            console.log('PASS Firefox + Violentmonkey:', name);
        }
        if (!process.argv.includes('--delegated')) {
            app = await newTab(provider);
            await enroll();
            for (const name of ['allow', 'deny', 'replace', 'switch', 'navigate', 'edit', 'revoke']) await attempt(name);
            // Reopening the existing Mesh profile checks that Connect never entered the sync roster.
            for (const name of ['lock', 'leave']) {
                await switchTo(app);
                await driver.navigate().refresh();
                await enroll();
                await attempt(name);
            }
            await switchTo(app);
            await driver.close();
            // Marionette needs a live browsing context before newWindow.
            await switchTo(form);
        }

        // All three trusted contexts are real browser pages. The local native
        // service counts protocol operations without recording message bodies.
        const counts = () => driver.executeAsyncScript(`
            const done = arguments[0];
            fetch('/stats').then(res => res.json()).then(done, () => done(null));
        `);
        async function delegated(choice) {
            app = await newTab(provider + '/delegate');
            await expectStatus('output', 'Vault unlocked');
            const approver = await newTab(member);
            await expectStatus('output', 'Member ready');
            const join = await enroll(true);
            await switchTo(approver);
            await click('receive');
            await expectStatus('output', 'Waiting for grant');
            await switchTo(join);
            await click('receive');
            await expectStatus('output', 'Waiting for grant');
            await switchTo(app);
            await click('delegate');
            await expectStatus('output', 'Delegated');
            const offline = choice !== 'revoke';
            if (offline) {
                await driver.close();
                assert(!(await driver.getAllWindowHandles()).includes(app));
            }
            await switchTo(join);
            await expectStatus('output', 'Ready for one fill');
            await switchTo(approver);
            await expectStatus('output', 'Listening');
            const before = await counts();
            assert(before && Number.isInteger(before.query) && Number.isInteger(before.forward));
            await switchTo(form);
            await driver.get(login);
            await (await find('button')).click();
            const popup = await otherWindow(client + '/');
            await switchTo(approver);
            await driver.wait(until.elementIsVisible(await find('#allow')), 24000);
            assert.equal(await (await find('strong')).getText(), login);
            assert.equal(await (await find('span')).getText(), 'demo@example.test');
            const after = await counts();
            assert.equal(after.query, before.query + 1);
            assert.equal(after.forward, before.forward + 1);
            const empty = "return [...document.querySelectorAll('input')].every(input => !input.value)";
            await switchTo(form);
            assert(await driver.executeScript(empty));
            if (choice === 'revoke') {
                await switchTo(app);
                await click('revoke');
                await expectStatus('output', 'Revoked');
                await switchTo(approver);
                await driver.wait(until.elementIsNotVisible(await find('#allow')), 12000);
            } else {
                await switchTo(approver);
                await click(choice);
            }
            await switchTo(form);
            await expectStatus('button', choice === 'allow' ? 'Filled · Review before signing in' : 'Not filled · Try again');
            if (choice === 'allow') {
                assert(await driver.executeScript(`return document.querySelector('[type=password]').value==='demo-only-123'
                    && document.querySelector('input').value==='demo@example.test' && typeof window.GM==='undefined'`));
                await switchTo(popup);
                await driver.close();
                await switchTo(form);
                await driver.navigate().refresh();
                await (await find('button')).click();
                const replay = await otherWindow(client + '/');
                await switchTo(form);
                await expectStatus('button', 'Not filled · Try again');
                assert(await driver.executeScript(empty));
                await switchTo(approver);
                assert.deepEqual(await counts(), after);
                await switchTo(replay);
                await driver.close();
            } else {
                assert(await driver.executeScript(empty));
                await switchTo(popup);
                await driver.close();
            }
            for (const tab of [join, approver, ...offline ? [] : [app]]) {
                await switchTo(tab);
                await driver.close();
            }
            await switchTo(form);
            console.log('PASS Firefox + Violentmonkey → Headless → Member:', choice, offline ? '(owner offline)' : '');
        }
        if (!process.argv.includes('--direct-only')) {
            for (const choice of ['allow', 'deny', 'revoke']) await delegated(choice);
        }
    } finally {
        try { if (driver) await driver.quit(); } finally { lab.kill(); }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
