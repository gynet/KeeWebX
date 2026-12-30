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
        const { login, provider, client, hosts } = JSON.parse(line);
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
                    if ((await driver.getCurrentUrl()).startsWith(prefix)) return handle;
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
            await newTab(provider);
            await switchTo(form);
            await driver.get(login);
            await find('button');
            console.log('Click Fill with KeeWebX Demo, switch to App approval, then return to Demo login.');
            console.log('Press Enter to close the temporary profile. It closes automatically in two minutes.');
            const terminal = createInterface({ input: process.stdin });
            const limit = setTimeout(() => terminal.close(), 120000);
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
            await driver.wait(async () => (await element.getText()) === expected, 12000)
                .catch(async () => { throw Error('Expected ' + expected + ', observed ' + await element.getText()); });
        }
        // A cross-origin destination must not even open the companion.
        await switchTo(form);
        await driver.get(login);
        const initial = await driver.getAllWindowHandles();
        const button = await find('button');
        await driver.executeScript("document.querySelector('form').action = 'https://different.example/'");
        await button.click();
        await expectStatus('button', 'Not filled');
        assert.equal((await driver.getAllWindowHandles()).length, initial.length);
        console.log('PASS Firefox + Violentmonkey: reject a different form origin');
        async function attempt(name) {
            await switchTo(form);
            const app = await newTab(provider);
            await switchTo(form);
            await driver.get(login);
            const fill = await find('button');
            // Only a real user gesture may open the companion.
            await driver.executeScript("document.querySelector('button').click()");
            assert.equal(await fill.getText(), 'Fill with KeeWebX Demo');
            await fill.click();
            const popup = await otherWindow(client + '/');
            const output = await find('output');
            await driver.wait(async () => (await output.getText()) !== 'Checking request', 9000);
            await switchTo(app);
            await driver.wait(until.elementIsVisible(await find('#allow')), 18000);
            assert.equal(await (await find('strong')).getText(), login);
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
            if (name === 'navigate') {
                await expectStatus('output', 'Request ended');
            } else {
                await (await find('#' + (['lock', 'deny'].includes(name) ? name : 'allow'))).click();
                const expected = name === 'lock' ? 'Request ended' :
                    ['deny', 'edit'].includes(name) ? 'Denied' : 'Delivered to client';
                await expectStatus('output', expected);
            }
            await switchTo(form);
            if (name !== 'navigate') await expectStatus('button', name === 'allow' ? 'Demo filled' : 'Not filled');
            if (name === 'allow') {
                assert(await driver.executeScript(`return document.querySelector('[type=password]').value==='demo-only-123'
                    && document.querySelector('input').value==='demo@example.test' && typeof window.GM==='undefined'`));
            } else if (name === 'replace' || name === 'switch') {
                assert(await driver.executeScript("return !document.querySelector('[type=password]').value"));
            } else assert(await driver.executeScript(empty));
            for (const handle of [popup, app]) {
                await switchTo(handle);
                await driver.close();
            }
            console.log('PASS Firefox + Violentmonkey:', name);
        }
        for (const name of ['allow', 'deny', 'lock', 'edit', 'replace', 'switch', 'navigate']) await attempt(name);
    } finally {
        try { if (driver) await driver.quit(); } finally { lab.kill(); }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
