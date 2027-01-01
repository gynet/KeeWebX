// Local UI feasibility test only. Run with the Firefox environment from sites-firefox.cjs.
// node e2e/connect-mesh/inline-isolation.cjs
// All controls are inert. The dots are constant decoration. No password, pairing,
// Connect code, reminder delivery or fill operations are involved.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { Builder, By, until } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');

function userscript(origin) {
    return `// ==UserScript==
// @name         Local inline isolation test
// @version      1.0
// @include      ${origin}/fixture
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM_info
// ==/UserScript==
if (location.href === '${origin}/fixture' && GM_info.scriptHandler === 'Violentmonkey') {
    for (const [id, caption] of [
        ['plain', 'amber@example.invalid · ••••••••'],
        ['closed', 'indigo@example.invalid · ••••••••'],
        ['plain-remind', 'Remind Sample Birch'],
        ['closed-remind', 'Remind Sample Pine']
    ]) {
        const host = document.createElement('div');
        host.id = id;
        const root = id.startsWith('closed') ? host.attachShadow({ mode: 'closed' }) : host;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = caption;
        button.style.cssText = 'width:100%;height:100%;user-select:none';
        // Publish only test counters. All decisions here are inert.
        let accepted = 0, ignored = 0;
        button.addEventListener('click', event => {
            if (event.isTrusted) host.dataset.accepted = String(++accepted);
            else host.dataset.ignored = String(++ignored);
        });
        root.append(button);
        document.getElementById('grid').append(host);
    }
}`;
}

// Run in the site's own JavaScript realm, before the userscript.
function site() {
    const mutations = [], paths = [];
    new MutationObserver(records => {
        for (const record of records) {
            for (const node of record.addedNodes) mutations.push(node.textContent);
        }
    }).observe(document.body, { subtree: true, childList: true });
    document.addEventListener('click', event => {
        paths.push(event.composedPath().map(node => node.textContent).join(' '));
    }, true);
    window.visibleText = () => ({
        body: document.body.innerText,
        markup: document.body.innerHTML,
        mutations: mutations.join(' '),
        paths: paths.join(' ')
    });
    window.simulate = () => {
        for (const suffix of ['', '-remind']) {
            document.querySelector('#plain' + suffix + ' button').click();
            document.getElementById('closed' + suffix).click();
        }
    };
}

const fixture = `<!doctype html><title>Inline isolation lab</title>
<style>
    #grid { display:grid; grid-template:repeat(4, 60px) / 360px; }
    #plain { grid-area:1/1; }
    #closed, #cover { grid-area:2/1; }
    #plain-remind { grid-area:3/1; }
    #closed-remind, #cover.reminder { grid-area:4/1; }
    #cover { z-index:1; background:black; color:white; line-height:60px; text-align:center; }
    #cover.pass { pointer-events:none; }
</style>
<body><main id="grid"><div id="cover" hidden>Opaque test cover</div></main>
<script src="/site.js"></script></body>`;

async function run(origin) {
    const { KX_VM_XPI, KX_FIREFOX, KX_GECKODRIVER } = process.env;
    assert(KX_VM_XPI && KX_FIREFOX && KX_GECKODRIVER, 'Set KX_VM_XPI, KX_FIREFOX and KX_GECKODRIVER');
    const options = new firefox.Options().setBinary(KX_FIREFOX).addArguments('-headless')
        .setPreference('intl.locale.requested', 'en-US').setPreference('extensions.update.enabled', false)
        .setPreference('network.proxy.type', 1).setPreference('network.proxy.http', '127.0.0.1')
        .setPreference('network.proxy.http_port', 1).setPreference('network.proxy.ssl', '127.0.0.1')
        .setPreference('network.proxy.ssl_port', 1).setPreference('network.proxy.no_proxies_on', '127.0.0.1')
        .setPreference('network.dns.disablePrefetch', true).setPreference('network.trr.mode', 5)
        .setPreference('dom.push.enabled', false).setPreference('signon.rememberSignons', false);
    const driver = await new Builder().forBrowser('firefox').setFirefoxOptions(options)
        .setFirefoxService(new firefox.ServiceBuilder(KX_GECKODRIVER)).build();
    try {
        await driver.manage().setTimeouts({ pageLoad: 12000, script: 5000 });
        const find = selector => driver.wait(until.elementLocated(By.css(selector)), 10000);
        await driver.installAddon(KX_VM_XPI, false);
        await driver.sleep(1400);
        const page = await driver.getWindowHandle();
        await driver.get(origin + '/install');
        await (await find('#install')).click();
        const installer = await driver.wait(async () => (await driver.getAllWindowHandles()).find(id => id !== page), 10000);
        await driver.switchTo().window(installer);
        await driver.wait(async () => (await driver.getCurrentUrl()).startsWith('moz-extension://'), 10000);
        const install = await driver.wait(until.elementLocated(By.xpath("//button[normalize-space(.)='Install']")), 12000);
        await driver.wait(until.elementIsEnabled(install), 10000);
        await install.click();
        await driver.wait(until.elementTextContains(await find('body'), 'Script installed'), 6000);
        await driver.switchTo().window(page);
        await driver.get(origin + '/fixture');

        await find('#closed-remind');
        assert(await driver.executeScript(`
            return typeof window.GM_info === 'undefined' &&
                ['closed', 'closed-remind'].every(id => {
                    const host = document.getElementById(id);
                    return !host.shadowRoot && !host.querySelector('button');
                });
        `));
        await driver.executeScript('window.simulate()');
        const cover = await find('#cover');
        for (const [suffix, caption] of [['', 'indigo@example.invalid · ••••••••'], ['-remind', 'Remind Sample Pine']]) {
            const plain = await find('#plain' + suffix);
            const closed = await find('#closed' + suffix);
            assert.equal(await plain.getAttribute('data-ignored'), '1');
            assert.equal(await plain.getAttribute('data-accepted'), null);
            assert.equal(await closed.getAttribute('data-accepted'), null);
            assert.equal(await closed.getAttribute('data-ignored'), null);
            // Only privileged WebDriver verifies the rendered text and button geometry.
            const button = await (await closed.getShadowRoot()).findElement(By.css('button'));
            assert.equal(await button.getText(), caption);
            const { x, y, width, height } = await button.getRect();
            const click = () => driver.actions().move({ x: x + width / 2, y: y + height / 2 }).click().perform();
            await click();
            assert.equal(await closed.getAttribute('data-accepted'), '1', 'Uncovered positive control');

            await driver.executeScript(`
                arguments[0].className = arguments[1] ? 'reminder' : '';
                arguments[0].hidden = false;
            `, cover, suffix);
            assert(await cover.isDisplayed());
            assert.deepEqual(await cover.getRect(), await button.getRect());
            assert.equal(await cover.getCssValue('background-color'), 'rgb(0, 0, 0)');
            await click();
            assert.equal(await closed.getAttribute('data-accepted'), '1', 'The site can block interaction');
            await driver.executeScript('arguments[0].classList.add("pass")', cover);
            assert(await cover.isDisplayed());
            assert.deepEqual(await cover.getRect(), await button.getRect());
            await click();
            assert.equal(await closed.getAttribute('data-accepted'), '2', 'Trusted input can reach an obscured label');
            await driver.executeScript('arguments[0].hidden = true', cover);
            console.log(suffix ? 'Remind' : 'Account', 'ignored scripted clicks but accepted a trusted click under an opaque cover');
        }
        const text = await driver.executeScript('return window.visibleText()');
        for (const [source, value] of Object.entries(text)) {
            assert.match(value, /amber@example[.]invalid/, source);
            assert.match(value, /Sample Birch/, source);
            assert.doesNotMatch(value, /indigo@example[.]invalid|Sample Pine/, source);
        }
        console.log('PASS Firefox + Violentmonkey: plain labels visible, closed labels absent from page text, ' +
            'markup, observed additions and event paths. Inline UI remains unsafe for decisions.');
    } finally {
        await driver.quit();
    }
}

async function main() {
    const server = createServer((request, response) => {
        const host = '127.0.0.1:' + server.address().port;
        if (request.method !== 'GET' || request.headers.host !== host) return response.writeHead(403).end();
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Content-Security-Policy',
            "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
        const send = (body, type = 'text/html') => response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(body);
        if (request.url === '/install') return send('<a id="install" href="/lab.user.js">Install local fixture</a>');
        if (request.url === '/lab.user.js') return send(userscript('http://' + host), 'application/javascript');
        if (request.url === '/fixture') return send(fixture);
        if (request.url === '/site.js') return send('(' + site.toString() + ')()', 'application/javascript');
        response.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { await run('http://127.0.0.1:' + server.address().port); }
    finally { server.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
