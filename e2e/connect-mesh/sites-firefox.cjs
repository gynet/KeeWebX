// End-to-end test for the site userscript with a real Violentmonkey install.
// Both sign-in sites, the companion, the owner and discovery traffic stay local.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, writeFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { Builder, By, Key, until } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');

async function main() {
    const measure = process.argv.includes('--measure-reminder');
    const reminders = measure || process.argv.includes('--reminders');
    const retry = process.argv.includes('--retry');
    const migrate = process.argv.includes('--migrate');
    const unified = migrate || process.argv.includes('--unified');
    let useUnified = unified && !migrate;
    const marker = name => 'keewebx/site/1/' + name + (useUnified ? '/unified' : '');
    assert([retry, reminders, unified].filter(Boolean).length <= 1);
    const { KX_VM_XPI, KX_FIREFOX, KX_GECKODRIVER, KX_SITES_SCREENSHOTS } = process.env;
    assert(KX_VM_XPI && KX_FIREFOX && KX_GECKODRIVER, 'Set KX_VM_XPI, KX_FIREFOX and KX_GECKODRIVER');
    const args = [resolve(__dirname, 'sites-lab.ts')];
    if (unified) args.push('--unified');
    const lab = spawn('bun', args, { stdio: [retry ? 'pipe' : 'ignore', 'pipe', 'inherit'] });
    let driver;
    try {
        const lines = createInterface({ input: lab.stdout });
        const [line] = await Promise.race([once(lines, 'line'), once(lab, 'exit').then(() => { throw Error('Lab stopped'); })]);
        const { login, otherLogin, client, provider, hosts } = JSON.parse(line);
        assert.notEqual(login, otherLogin);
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
                        !input.value || (input.type === 'radio' && input.name === 'connection-mode' &&
                            ['direct-only', 'allow-relay', 'relay-only'].includes(input.id) && input.value === 'on'));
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
        async function installScript() {
            await switchTo(form);
            await driver.get(login + '/install');
            await openWindow(() => click(migrate && !useUnified ? '#preview' : '#install'), 'moz-extension://');
            const dashboard = new URL('/options/index.html', await driver.getCurrentUrl()).href;
            const install = await driver.wait(until.elementLocated(By.xpath("//button[normalize-space(.)='Install']")), 12000);
            await driver.wait(until.elementIsEnabled(install), 10000);
            await install.click();
            await driver.wait(until.elementTextContains(await find('body'), 'Script installed'), 6000);
            return dashboard;
        }
        const dashboard = await installScript();
        console.log('PASS Firefox: temporary profile and real Violentmonkey userscript install');

        // Use a separate window so switching to the owner does not hide the login page.
        await switchTo(form);
        await driver.switchTo().newWindow('window');
        const owner = await driver.getWindowHandle();
        await driver.get(provider + (reminders ? '/?reminders' : '/'));
        await driver.wait(() => driver.executeScript('return !!window.siteOwner'), 10000);
        const reads = () => driver.executeScript('return siteOwner.reads()');
        const empty = () => driver.executeScript(`
            return !document.querySelector('#username').value && !document.querySelector('#password').value
                && !window.submitted && !window.writes;
        `);

        let defaultPosition, movedPosition;
        async function openPicker(origin, first = false, path = '/signin') {
            await switchTo(form);
            await driver.get(origin + path);
            const action = await visible('#kwx-connect');
            if (first) await capture('keewebx-sites-login');
            const before = await driver.getAllWindowHandles();
            await driver.executeScript(`
                // Count the public readiness marker. Never copy message contents out of the page.
                const [, origin, ready] = arguments;
                window.markers = 0;
                window.clean = true;
                window.addEventListener('message', event => {
                    if (event.origin !== origin) return;
                    window.markers++;
                    window.clean &&= event.data === ready && !event.ports.length;
                });
                window.writes = 0;
                document.addEventListener('input', event => {
                    window.writes++;
                    window.clean &&= event.data === null;
                    if (event.target.id === 'search') window.searchEdited = true;
                });
                document.querySelector('#panel button')?.addEventListener('click', () => { window.submitted = true; });
                document.addEventListener('submit', event => {
                    event.preventDefault();
                    window.submitted = true;
                });
                arguments[0].click();
            `, action, client, marker('ready'));
            assert.deepEqual(await driver.getAllWindowHandles(), before, 'Ignore untrusted clicks');
            assert(await empty());
            if (first) {
                defaultPosition = await action.getRect();
                await driver.actions().dragAndDrop(action, { x: -120, y: -80 }).perform();
                movedPosition = await action.getRect();
                assert(movedPosition.x < defaultPosition.x - 80 && movedPosition.y < defaultPosition.y - 50,
                    'Dragging must move the launcher');
                assert.deepEqual(await driver.getAllWindowHandles(), before, 'Dragging must not open the picker');
                assert(await empty());
            } else {
                const expected = origin === login ? movedPosition : defaultPosition;
                await driver.wait(async () => {
                    const { x, y } = await action.getRect();
                    return Math.hypot(x - expected.x, y - expected.y) < 3;
                }, 2000, 'Restore the launcher position only on the original site');
            }
            const popup = await openWindow(() => action.click(), client + '/connect/fill.html');
            await driver.wait(until.elementTextIs(await find('#site'), origin), 8000, 'Wrong requesting origin');
            return popup;
        }

        async function browserIdentity(expectUnusedReminder = false) {
            // Only a fingerprint of the public client identity leaves the companion.
            const fingerprint = await driver.executeAsyncScript(`
                const [expectUnusedReminder, done] = arguments, scope = 'urn:keewebx:connect:sites:1';
                const open = indexedDB.open('keewebx-connect-companion');
                open.onsuccess = () => {
                    const db = open.result;
                    const store = db.transaction('members').objectStore('members');
                    const count = store.count(), request = store.get(scope);
                    request.onsuccess = async () => {
                        db.close();
                        const profile = request.result;
                        if (count.result !== 1 || profile?.link.origin !== scope || !profile.link.clientKey ||
                            !(profile.keys.privateKey instanceof CryptoKey) || profile.keys.privateKey.extractable ||
                            /demo@example|other@example|demo-only-123|other-only-456|provider-only-demo-field/.test(JSON.stringify(profile))) {
                            return done(null);
                        }
                        if (expectUnusedReminder) {
                            const phone = profile.reminders?.[profile.link.ownerKey];
                            if (phone?.target?.name !== 'Lab phone' || phone.target.expires <= Date.now() ||
                                !phone.target.endpoint || phone.sent !== undefined) return done(null);
                        }
                        const key = new TextEncoder().encode(profile.link.clientKey);
                        done(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', key))));
                    };
                };
            `, expectUnusedReminder);
            assert(fingerprint?.length === 32, expectUnusedReminder ? 'Expected a valid, unused phone reminder' :
                'One browser pairing, a non-exportable private key and no saved login');
            return fingerprint;
        }

        async function rejectUnverifiedOpener() {
            // A user gesture on a site's own button is not a userscript-issued ticket.
            // The public ready marker alone cannot authorize this opener to claim the other site.
            await switchTo(form);
            await driver.get(login + '/signin');
            await driver.executeScript(`
                const [companion, claimed, ready, attach] = arguments;
                const button = document.createElement('button');
                button.id = 'site-button';
                button.textContent = 'Open companion';
                button.onclick = () => {
                    const popup = window.open(companion + '/connect/fill.html', '_blank', 'popup,width=420,height=640');
                    window.addEventListener('message', event => {
                        if (event.source !== popup || event.origin !== companion || event.data !== ready) return;
                        const channel = new MessageChannel();
                        channel.port1.onmessage = () => { window.unexpectedReply = true; };
                        popup.postMessage({ kind: attach, id: crypto.randomUUID(),
                            proof: crypto.randomUUID(), origin: claimed }, companion, [channel.port2]);
                        window.testSent = true;
                    });
                };
                document.body.append(button);
            `, client, otherLogin, marker('ready'), marker('attach'));
            await openWindow(() => click('#site-button'), client + '/connect/fill.html');
            await driver.wait(until.elementTextIs(await find('#site'), 'Site unavailable'), 20000);
            assert(await driver.executeScript(`
                return ['pair', 'search', 'qr', 'compare'].every(id => document.getElementById(id).hidden);
            `));
            await driver.close();
            await switchTo(form);
            assert(await driver.executeScript('return window.testSent && !window.unexpectedReply'));
            assert(await empty());
            await switchTo(owner);
            assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
            assert.equal(await reads(), 1);
            console.log('PASS Firefox + Violentmonkey: unverified site opener rejected');
        }

        const exerciseModes = () => require('./unified-modes.cjs')({ driver, form, client, login, empty });
        let modes = useUnified ? await exerciseModes() : undefined;
        let first = await openPicker(login, true);
        if (!retry && !reminders) {
            // An SPA can change its URL without firing pagehide. The old
            // picker used to stay on screen after releasing its lock.
            await visible('#pair');
            const count = (await driver.getAllWindowHandles()).length;
            await switchTo(form);
            await driver.executeScript('history.pushState(null, "", "/changed")');
            await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(first),
                4000, 'Stale picker after a same-document navigation');
            first = await openPicker(login);
            assert.equal((await driver.getAllWindowHandles()).length, count, 'Only the new picker should remain');
            console.log('PASS Firefox: same-document navigation retires the first picker before reopening');
        }
        await click('#settings-open');
        assert(!await (await find('#pair')).isDisplayed());
        assert(await (await find('#route')).isDisplayed());
        assert(!await (await find('#manage')).isDisplayed());
        await click('#settings-back');
        assert(!await (await find('#route')).isDisplayed());
        await switchTo(form);
        const cancelKey = await visible('#kwx-connect');
        assert.equal(await cancelKey.getText(), '×');
        await driver.actions().dragAndDrop(cancelKey, { x: -40, y: -32 }).perform();
        const after = await cancelKey.getRect();
        assert(after.x < movedPosition.x - 25 && after.y < movedPosition.y - 20);
        movedPosition = after;
        assert.equal(await cancelKey.getText(), '×', 'Dragging the pending launcher must not cancel');
        assert(await empty());
        // A second origin cannot replace this verified picker or begin another pairing.
        await driver.switchTo().newWindow('window');
        const competing = await driver.getWindowHandle();
        await driver.get(otherLogin + '/signin');
        const existing = await driver.getAllWindowHandles();
        // The first picker must survive longer than the manager's 8s hint.
        if (!reminders && !retry) await driver.sleep(8200);
        await driver.executeScript(`const ready = arguments[0]; window.markers = 0; window.addEventListener('message', event => {
            if (event.data === ready) window.markers++;
        });`, marker('ready'));
        await click('#kwx-connect');
        await driver.wait(async () => {
            const handles = await driver.getAllWindowHandles();
            const label = await (await find('#kwx-connect')).getAttribute('aria-label');
            return label !== 'Cancel KeeWebX request' && label !== 'KeeWebX · Pair or fill' &&
                handles.length === existing.length && existing.every(id => handles.includes(id));
        }, 8000, 'Only one picker may stay open');
        assert(await empty());
        assert.equal(await driver.getWindowHandle(), competing);
        assert.equal(await driver.executeScript('return window.markers'), 0, 'Avoid opening a duplicate picker');
        await driver.close();
        await switchTo(first);
        assert.equal(await (await find('#site')).getText(), login);
        console.log('PASS Firefox: one verified picker, other origin cannot replace its target');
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
        await click('#settings-open');
        assert(await (await find('#manage')).isDisplayed());
        await capture('keewebx-sites-settings');
        await click('#forget-start');
        assert(await (await find('#forget')).isDisplayed());
        await click('#forget-cancel');
        assert(!await (await find('#forget')).isDisplayed());
        await driver.actions().sendKeys(Key.ESCAPE).perform();
        if (retry) {
            // Both form checks can finish between WebDriver polls. Observe the
            // Settings button when each check leaves the local picker.
            await driver.executeScript(`
                const port = window.MessagePort.prototype;
                const send = port.postMessage;
                const checks = window.settingsDisabledAtCheck = [];
                port.postMessage = function (message) {
                    if (message === 'check') {
                        checks.push(document.querySelector('#settings-open').disabled);
                        if (checks.length === 2) port.postMessage = send;
                    }
                    return send.apply(this, arguments);
                };
            `);
            const armed = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
            lab.stdin.write('interrupt\n');
            assert.equal((await armed)[0], 'armed');
        }
        await click('#search');
        if (retry) {
            // No second click. The form stays empty until a selection and approval.
            const [result] = await once(lines, 'line', { signal: AbortSignal.timeout(15000) });
            assert.match(result, /^dropped [1-9][0-9]*$/);
            await status(/^Choose one login/);
            assert.deepEqual(await driver.executeScript('return window.settingsDisabledAtCheck'), [true, true],
                'Settings must stay disabled during both the initial form check and the retry');
            assert(await (await find('#settings-open')).isEnabled(), 'Restore Settings after the retry');
            console.log('PASS Firefox: one search recovered after 6.1 seconds of silent discovery');
        }
        console.log('PASS Firefox: trusted pairing, separate settings and cancelled forget');

        const identity = await browserIdentity();
        if (migrate) {
            await status(/^Choose one login/);
            await driver.close();
            await switchTo(form);
            await driver.get(dashboard);
            await click('.script:not(.disabled) .script-buttons-left a[data-hotkey]:not([href])');
            await find('.script.disabled');
            useUnified = true;
            await installScript();
            modes = await exerciseModes();
            first = await openPicker(login, true);
            await status(/^Choose one login/);
            assert.deepEqual(await browserIdentity(), identity, 'Disabling Sites must preserve its identity in unified Mesh');
            console.log('PASS Firefox: existing Sites pairing and grant retained without pairing again');
        }
        if (reminders) {
            const observeFirstReminder = () => driver.executeScript(`
                const observer = new MutationObserver(check);
                function check() {
                    if (!document.querySelector('#reminders button')?.getClientRects().length) return;
                    observer.disconnect();
                    window.pickerToRemind = Math.round(performance.now());
                }
                observer.observe(document.querySelector('#reminders'), { childList: true, attributes: true });
                check();
            `);
            const titles = async () => {
                const picker = await (await find('#choices')).getShadowRoot();
                const cards = await picker.findElements(By.css('article.account .account-info span bdi'));
                return Promise.all(cards.map(card => card.getText()));
            };
            await status(/^Choose one login/);
            assert.deepEqual(await titles(), ['Demo login']);
            assert.deepEqual(await browserIdentity(true), identity);
            await driver.close();
            await switchTo(owner);
            if (!measure) {
                // The directory is live, but the phone's lookup listener misses the first scan.
                // Its saved subscription must not force a push or a second user gesture.
                const queries = await driver.executeScript('siteOwner.pauseLookup(); return siteOwner.queries()');
                const slowPicker = await openPicker(login);
                await observeFirstReminder();
                await status(/^Finding online devices/);
                await switchTo(owner);
                await driver.executeScript('setTimeout(() => siteOwner.resumeLookup(), 6100)');
                await switchTo(slowPicker);
                await status(/^Rechecking online devices/);
                await status(/^Choose one login/);
                const offered = await driver.executeScript('return window.pickerToRemind');
                assert(offered == null || offered >= 5000, 'Do not prompt for a reminder during the initial scan');
                assert.deepEqual(await titles(), ['Demo login']);
                assert.deepEqual(await browserIdentity(true), identity);
                assert.equal((await driver.findElements(By.css('#reminders button'))).length, 0);
                await driver.close();
                await switchTo(form);
                assert(await empty());
                await switchTo(owner);
                assert.equal(await driver.executeScript('return siteOwner.queries()'), queries + 1);
                assert.equal(await driver.executeScript('return siteOwner.approvals()'), 0);
                assert.equal(await reads(), 0);
                console.log('PASS Firefox: bound phone recovered after 6.1s with one query, no push, approval or fill');
            }
            await driver.executeScript('siteOwner.offline()');
            await status(/^Offline/);
            const popup = await openPicker(login);
            let pickerToRemind;
            if (measure) {
                await observeFirstReminder();
                pickerToRemind = await driver.wait(() => driver.executeScript('return window.pickerToRemind'),
                    18000, 'Missing reminder during the retry');
                assert(pickerToRemind >= 5000, 'Wait for the silent scan before offering a reminder');
                assert.match(await (await find('#status')).getText(), /^Rechecking online devices/,
                    'A manual reminder remains available during the automatic retry');
            } else {
                await status(/^Could not reach a device/);
                assert(await (await visible('#search')).isEnabled(), 'Allow a new search without a push');
                await click('#search');
                await status(/^Finding online devices/);
                assert.equal((await driver.findElements(By.css('#reminders button'))).length, 0);
                await status(/^Could not reach a device/);
                assert.deepEqual(await browserIdentity(true), identity, 'A manual retry keeps the original subscription unused');
            }
            const targets = await driver.findElements(By.css('#reminders button'));
            assert.equal(targets.length, 1, 'Offer only the bound phone');
            assert.match(await targets[0].getText(), /^Remind Lab phone · [0-9a-f]{10}$/);
            assert.deepEqual(await titles(), []);
            if (measure) await driver.executeScript(`
                document.querySelector('#reminders button').addEventListener('click', () => {
                    window.remindedAt = Date.now();
                }, { once: true, capture: true });
            `);
            await click('#reminders button');
            await status(/^Could not confirm the reminder/);
            const reminded = measure && await driver.executeScript('return window.remindedAt');
            assert.equal((await driver.findElements(By.css('#reminders button'))).length, 0);
            await switchTo(owner);
            assert.equal(await reads(), 0);
            assert.equal(await driver.executeScript('return siteOwner.approvals()'), 0);
            if (measure) {
                await driver.sleep(Math.max(0, reminded + 5000 - Date.now()));
                await driver.executeScript(`
                    const button = document.querySelector('#approve');
                    button.addEventListener('click', () => { window.clickedAt = Date.now(); }, { capture: true, once: true });
                    const observer = new MutationObserver(() => {
                        if (button.getClientRects().length) {
                            window.promptAt = Date.now();
                            observer.disconnect();
                        }
                    });
                    observer.observe(document.body, { childList: true, attributes: true, subtree: true });
                    window.wakeAt = Date.now();
                    siteOwner.reopen();
                `);
            } else await driver.executeScript('siteOwner.reopen()');
            await switchTo(popup);
            // A single current match on the selected phone goes straight
            // to approval. No picker click, cached row or password read.
            await status(/^Your device received the request/);
            assert.deepEqual(await titles(), []);
            assert.deepEqual(await browserIdentity(), identity);
            assert(!await (await find('#settings-open')).isEnabled(), 'No navigation during approval');
            await switchTo(owner);
            await visible('#deny');
            assert.equal(await reads(), 0);
            assert.equal(await (await find('#account')).getText(), 'demo@example.test · Updated login · Connect lab');
            assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
            if (measure) {
                await switchTo(form);
                assert(await empty());
                await driver.executeScript(`
                    document.addEventListener('input', () => {
                        if (document.querySelector('#password').value && document.querySelector('#username').value)
                            window.filledAt = Date.now();
                    }, { capture: true });
                `);
                await switchTo(owner);
                await click('#approve');
                const [wake, prompt, clicked] = await driver.executeScript('return [window.wakeAt, window.promptAt, window.clickedAt]');
                await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(popup), 8000);
                assert.equal(await reads(), 1);
                assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
                await switchTo(form);
                const filled = await driver.executeScript(`
                    return window.writes === 2 && !window.submitted &&
                        document.querySelector('#username').value === 'demo@example.test' &&
                        document.querySelector('#password').value === 'demo-only-123' && window.filledAt;
                `);
                assert(wake >= reminded && prompt >= wake && clicked >= prompt && filled >= clicked);
                console.log('MEASURE simulated phone wake (ms)', JSON.stringify({
                    pickerToRemind, simulatedWake: wake - reminded, reopenToApproval: prompt - wake,
                    automation: clicked - prompt, approveToFill: filled - clicked, total: filled - reminded
                }));
                return;
            }
            await click('#deny');
            await switchTo(popup);
            await status(/^Request declined/);
            await switchTo(owner);
            assert.equal(await reads(), 0);
            // A new search shares the picker's one-use notification port.
            await driver.executeScript('siteOwner.offline()');
            await status(/^Offline/);
            await switchTo(popup);
            await click('#search');
            await status(/^No device (online|ready)/);
            assert.equal((await driver.findElements(By.css('#reminders button'))).length, 0, 'Do not offer a spent reminder');
            assert.match(await (await find('#status')).getText(), /reopen.*reminder/i);
            await switchTo(owner);
            assert.equal(await reads(), 0);
            assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
            await switchTo(form);
            assert(await empty());
            console.log('PASS Firefox + Violentmonkey: one reminder, fresh single match straight to approval, denial, no duplicate or fill');
            return;
        }
        let approved = 0;
        const cases = [[login, 'approve'], [otherLogin, 'approve'], [login, 'deny']];
        if (unified) cases.splice(1, 0, [otherLogin, 'switch']);
        if (retry) cases.push([login, 'approve', '/panel'], [login, 'deny', '/panel']);
        cases.push([otherLogin, 'revoke']);
        for (const [origin, decision, path = '/signin'] of cases) {
            const firstRequest = approved === 0;
            const lookupGap = retry && origin === otherLogin && decision === 'approve';
            let queries;
            if (lookupGap) {
                // The owner can answer the directory even while its vault listener is renewing.
                await switchTo(owner);
                queries = await driver.executeScript('siteOwner.pauseLookup(); return siteOwner.queries()');
            }
            const popup = firstRequest ? first : await openPicker(origin, false, path);
            if (lookupGap) {
                await status(/^Finding online devices/);
                await switchTo(owner);
                await driver.executeScript('setTimeout(() => siteOwner.resumeLookup(), 6100)');
                await switchTo(popup);
                const message = await find('#status');
                await driver.wait(async () => /^(Choose one login|No device ready)/.test(await message.getText()), 16000);
                assert.match(await message.getText(), /^Choose one login/);
                await switchTo(owner);
                assert.equal(await driver.executeScript('return siteOwner.queries()'), queries + 1);
                assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
                assert.equal(await reads(), 1);
                await switchTo(popup);
                console.log('PASS Firefox: recovered a silent lookup with an active directory, one query and no automatic approval');
            }
            await status(/^Choose one login\./);
            if (firstRequest) {
                await capture('keewebx-sites-picker');
                await click('#settings-open');
                assert(!await (await find('#fill')).isDisplayed());
                const stale = await (await find('#choices')).getShadowRoot();
                assert.equal((await stale.findElements(By.css('article.account'))).length, 0);
                await click('#settings-back');
                await click('#search');
                await status(/^Choose one login\./);
            }
            assert.deepEqual(await browserIdentity(), identity, 'Switching sites must preserve the browser identity');
            assert(!(await (await find('#pair')).isDisplayed()), 'The second site must not require pairing');
            assert(await driver.executeScript(`
                const choices = document.querySelector('#choices');
                return document.activeElement === choices && !choices.shadowRoot;
            `), 'The closed account picker should focus the first choice');
            // WebDriver can inspect the closed picker. Neither login page can access it.
            const picker = await (await find('#choices')).getShadowRoot();
            const cards = await picker.findElements(By.css('article.account'));
            assert.equal(cards.length, 1, 'Only the account for this origin may appear');
            const username = origin === login ? 'demo@example.test' : 'other@example.test';
            const title = origin === login ? 'Demo login' : 'Second login';
            assert.equal(await cards[0].findElement(By.css('strong bdi')).getText(), username);
            assert.equal(await cards[0].findElement(By.css('.account-info span bdi')).getText(), title);
            await driver.actions().sendKeys(Key.ENTER).perform();
            await status(/^Your device received the request/);
            assert(!await (await find('#settings-open')).isEnabled(), 'No navigation during approval');
            await switchTo(owner);
            await visible('#approve');
            assert.equal(await (await find('#site')).getText(), origin);
            assert.equal(await (await find('#account')).getText(), [username, title, 'Connect lab'].join(' · '));
            assert.equal(await reads(), approved, 'Keep password protected until approval');
            await switchTo(form);
            assert(await empty());
            assert(await driver.executeScript(`
                const content = document.body.innerText.replace(document.querySelector('h1').innerText, '');
                return !/@example.test|Demo login|Second login|Connect lab|demo-only-123|other-only-456/.test(content)
                    && typeof window.GM === 'undefined';
            `), 'No account metadata on the destination before approval');
            await switchTo(owner);
            if (decision === 'switch') {
                await modes.switchDuringApproval(popup);
                await switchTo(owner);
                await driver.wait(until.elementIsNotVisible(await find('#approval')), 12000,
                    'Withdrawing the old mode must cancel pending approval');
                assert.equal(await reads(), approved, 'Changing mode must not release the password');
                await switchTo(form);
                assert(await empty());
                continue;
            }
            await click('#' + decision);
            if (decision === 'revoke') {
                await driver.wait(until.elementIsNotVisible(await find('#approval')), 6000);
                assert.equal(await (await find('output')).getText(), 'Revoked');
            }
            if (decision === 'approve') {
                await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(popup),
                    8000, 'Close the picker after a confirmed fill');
            } else {
                await switchTo(popup);
                await status(/^Request (declined|ended)/);
            }
            await switchTo(owner);
            if (decision === 'approve') approved++;
            assert.equal(await reads(), approved, 'Read a password once per approval, never on denial or revocation');
            await switchTo(form);
            assert.equal(await driver.getCurrentUrl(), origin + path);
            if (path === '/panel') {
                assert(await driver.executeScript(`
                    return !document.forms.length && !document.querySelector('#search').value &&
                        document.querySelector('#panel input[type=checkbox]').checked &&
                        !window.searchEdited && !window.submitted;
                `), 'Leave the separate search field untouched and never click the login button');
            }
            assert(await driver.executeAsyncScript(`
                const done = arguments[0];
                indexedDB.databases().then(dbs => done(window.clean && window.markers === 1 &&
                    !dbs.length && !localStorage.length && !sessionStorage.length));
            `), 'No private message payload, port or saved state on the login origin');
            if (decision === 'approve') {
                assert(await driver.executeScript(`
                    return document.querySelector('#username').value === arguments[0]
                        && document.querySelector('#password').value === (arguments[1] ? 'demo-only-123' : 'other-only-456')
                        && [...document.querySelectorAll('form[hidden] input')].every(field => !field.value)
                        && window.writes === 2 && !window.submitted;
                `, username, origin === login), 'Fill only this site’s login once and never submit');
            } else assert(await empty(), 'Denied or revoked requests must not fill');
            if (decision === 'revoke') {
                await click('#kwx-connect');
                await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(popup), 4000,
                    'A deliberate click on × must close the pending picker');
                assert(await empty());
            } else if (decision === 'deny') {
                await switchTo(popup);
                await driver.close();
            }
            console.log('PASS Firefox + Violentmonkey: ' + new URL(origin).hostname + path + ' ' + decision);
            if (firstRequest) {
                // The launcher still opens when a site cannot be filled. A paired client must stop before lookup.
                await switchTo(form);
                await driver.get(login + '/signin');
                await driver.executeScript("document.querySelector('#login').action = arguments[0]", otherLogin + '/session');
                await openWindow(() => click('#kwx-connect'), client + '/connect/fill.html');
                await status(/^This form can submit elsewhere/);
                await driver.close();
                await switchTo(form);
                assert(await empty());
                // One click immediately after closing, while the old launcher
                // may still show ×. An invalid form must never start a lookup.
                const invalid = await openWindow(() => click('#kwx-connect'), client + '/connect/fill.html');
                await status(/^This form can submit elsewhere/);
                await switchTo(form);
                await driver.get(login + '/signin');
                await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(invalid),
                    4000, 'Navigation must close a stale picker even after a form error');
                await driver.executeScript("document.querySelector('#login').method = 'get'");
                const unsafe = await openWindow(() => click('#kwx-connect'), client + '/connect/fill.html');
                await status(/^This form does not use POST/);
                await click('#cancel');
                await switchTo(form);
                await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(unsafe),
                    4000, 'Close must dismiss an unsupported form');
                assert(await empty());
                await switchTo(owner);
                assert.equal(await driver.executeScript('return siteOwner.approvals()'), 1);
                console.log('PASS Firefox + Violentmonkey: unsafe form rejected without approval');
                await rejectUnverifiedOpener();
            }
        }
    } finally {
        try { if (driver) await driver.quit(); } finally { lab.kill(); }
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
