// Real-manager local regression. Supply a local Mozilla-signed Violentmonkey
// XPI, Firefox binary and geckodriver. Selenium creates a disposable profile.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { resolve } = require('node:path');
const { Builder, By, until, Key } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');

async function main() {
    const { KX_VM_XPI, KX_FIREFOX, KX_GECKODRIVER } = process.env;
    assert(KX_VM_XPI && KX_FIREFOX && KX_GECKODRIVER, 'Set KX_VM_XPI, KX_FIREFOX and KX_GECKODRIVER');
    const args = [resolve(__dirname, 'lab.ts')];
    const singlePage = process.argv.includes('--single-page');
    const delegatedOnly = process.argv.includes('--delegated');
    assert(!delegatedOnly || (!singlePage && !process.argv.includes('--direct-only')),
        'Delegation is only available in the separate legacy lab');
    if (singlePage) args.push('--single-page');
    const lab = spawn('bun', args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let driver;
    try {
        const lines = createInterface({ input: lab.stdout });
        const [line] = await Promise.race([once(lines, 'line'), once(lab, 'exit').then(() => { throw Error('Lab stopped'); })]);
        const { login, demo, provider, client, member, hosts } = JSON.parse(line);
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
                    // Focusing the demo while locating the installer would trigger
                    // its one-time recheck before installation has finished.
                    if (demo && handle === form && prefix === 'moz-extension://') continue;
                    await switchTo(handle);
                    const url = await driver.getCurrentUrl();
                    if (prefix === client + '/' ? url === prefix : url.startsWith(prefix)) return handle;
                }
            }, 12000);
        }
        await driver.installAddon(KX_VM_XPI, false);
        await driver.sleep(1400);
        const form = await active();
        await driver.get(demo || login + '/install');
        if (demo) {
            // The demo must never open a camera before the script is installed.
            await driver.executeScript(`
                window.testCameraRequests = 0;
                Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
                    async value() {
                        ++window.testCameraRequests;
                        throw new DOMException('Denied', 'NotAllowedError');
                    }
                });
            `);
            const recheck = await find('#recheck');
            await driver.wait(until.elementIsVisible(recheck), 6000);
            assert(!(await (await find('#pair')).isDisplayed()), 'Pairing must wait for the userscript');
            assert(!(await (await find('#scan-qr')).isDisplayed()));
            assert(await driver.executeScript(`
                return window.testCameraRequests === 0 && document.querySelector('#camera').hidden &&
                    !document.querySelector('#preview').srcObject;
            `));
            await recheck.click();
            await driver.wait(until.stalenessOf(recheck), 6000, 'Manual recheck did not reload the original tab');
        }
        const download = await find(demo ? '#install' : 'a');
        if (demo) {
            await driver.wait(until.elementIsVisible(download), 6000);
            assert.equal(await download.getAttribute('href'), login + '/connect/keewebx-connect-mesh.user.js');
            assert(!(await (await find('#pair')).isDisplayed()), 'Manual recheck must not bypass installation');
        }
        await download.click();
        await otherWindow('moz-extension://');
        const install = await driver.wait(until.elementLocated(By.xpath("//button[normalize-space(.)='Install']")), 12000);
        await driver.wait(until.elementIsEnabled(install), 10000);
        await install.click();
        await driver.wait(async () => (await driver.findElement(By.css('body')).getText()).includes('Script installed'), 6000);
        console.log('Installed local lab userscript');
        if (interactive) {
            await switchTo(form);
            await driver.get(demo || login);
            if (demo) await expectDemoReady();
            else {
                await find('button');
                await newTab(client + '/join');
            }
            await newTab(demo ? provider + '/direct' : provider);
            console.log('Invite the client, paste the invitation in the browser and compare the site and code in both tabs.');
            console.log('Request a fill, switch to App approval, then return to Demo login.');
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
        async function expectDemoReady() {
            await driver.wait(until.elementIsVisible(await find('#pair')), 6000, 'Pairing did not become available');
            assert(!(await (await find('#missing')).isDisplayed()));
            await expectStatus('output', 'Pair this browser');
            assert.equal((await driver.findElements(By.css('#headless, #other-mode'))).length, 0);
        }
        await switchTo(form);
        if (demo) {
            // The original tab must reload on return without a second user action.
            await driver.wait(until.stalenessOf(download), 8000, 'Returning after installation did not reload the demo');
            await expectDemoReady();
            await driver.navigate().refresh();
            await expectDemoReady();
            console.log('PASS Firefox + Violentmonkey: manual recheck, automatic return and normal refresh');
        } else {
            // A cross-origin destination must not even open the companion.
            await driver.get(login);
            const initial = await driver.getAllWindowHandles();
            const button = await find('button');
            await driver.executeScript("document.querySelector('form').action = 'https://different.example/'");
            await button.click();
            await expectStatus('button', 'Not filled · Try again');
            assert.equal((await driver.getAllWindowHandles()).length, initial.length);
            console.log('PASS Firefox + Violentmonkey: reject a different form origin');
        }
        // Inspect storage metadata only. The demo uses an empty disposable origin.
        const storage = () => driver.executeAsyncScript(`
            const done = arguments[0];
            indexedDB.databases().then(dbs => done({
                databases: dbs.map(db => [db.name, db.version]),
                local: localStorage.length, session: sessionStorage.length
            }), () => done(null));
        `);
        let app, initialStorage;
        const paired = 'Paired. Each fill needs vault access and approval.';
        const click = async id => (await find('#' + id)).click();
        async function captureQr(id) {
            const qr = await find('img#' + id);
            await driver.wait(until.elementIsVisible(qr), 6000);
            await driver.wait(() => driver.executeScript(`
                const img = arguments[0];
                return img.src.startsWith('data:image/') && img.complete && img.naturalWidth > 0;
            `, qr), 6000);
            // The driver transfers only the displayed pixels in both directions.
            await driver.executeScript('arguments[0].scrollIntoView({ block: "center" })', qr);
            return qr.takeScreenshot();
        }
        async function scanBrowserQr(clientTab, expected = 'Compare both codes') {
            await click('show-qr');
            const png = await captureQr('browser-qr');
            await switchTo(app);
            await driver.executeScript(`
                const pixels = Uint8Array.from(atob(arguments[0]), c => c.charCodeAt(0));
                const upload = new DataTransfer();
                upload.items.add(new File([pixels], 'browser.png', { type: 'image/png' }));
                document.querySelector('#image').files = upload.files;
            `, png);
            await click('scan');
            await expectStatus('output', expected);
            await switchTo(clientTab);
        }
        async function rejectWithoutAutofill(clientTab) {
            await switchTo(app);
            await click('autofill');
            await switchTo(clientTab);
            await scanBrowserQr(clientTab, 'Autofill via Mesh disabled');
            const output = await find('output');
            await driver.wait(until.elementTextContains(output, 'Autofill via Mesh is off'), 6000)
                .catch(async () => { throw Error('Missing owner settings hint, observed ' + await output.getText()); });
            assert(await driver.executeScript(`
                const el = id => document.getElementById(id);
                return !el('pair').hidden && !el('show-qr').disabled && el('reset').hidden &&
                    el('compare').hidden && !document.querySelector('code').textContent &&
                    el('owner-details').hidden && !el('owner-details').textContent &&
                    el('browser-qr').hidden && !el('browser-qr').hasAttribute('src') &&
                    el('direct').hidden && el('login').hidden;
            `), 'Refusal must clear the invitation and offer pairing again without Reset');
            assert.deepEqual(await storage(), initialStorage);
            // Retry on the same tabs with a fresh QR and no reset or reload.
            await switchTo(app);
            await click('autofill');
            await switchTo(clientTab);
        }
        async function scanOwnerQr(png) {
            // Only the camera source is simulated. The page plays a real video
            // stream and decodes the screenshot with its own QR scanner.
            await driver.executeScript(`
                const image = new Image();
                image.src = 'data:image/png;base64,' + arguments[0];
                const tracks = window.testCameraTracks = [];
                window.testCameraRequests = 0;
                Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
                    async value({ video, audio }) {
                        if (!video || audio !== false) throw Error('Video only');
                        const attempt = ++window.testCameraRequests;
                        if (attempt === 1) throw new DOMException('Denied', 'NotAllowedError');
                        if (attempt === 2) return new Promise(() => {});
                        await image.decode();
                        const canvas = document.createElement('canvas');
                        canvas.width = canvas.height = 640;
                        const ctx = canvas.getContext('2d');
                        ctx.fillStyle = 'white';
                        ctx.fillRect(0, 0, 640, 640);
                        const stream = canvas.captureStream(10);
                        const [track] = stream.getVideoTracks();
                        tracks.push(track);
                        const frame = () => {
                            if (track.readyState === 'ended') return;
                            ctx.drawImage(image, (640 - image.width) / 2, (640 - image.height) / 2);
                            setTimeout(frame, 100);
                        };
                        frame();
                        return stream;
                    }
                });
            `, png);
            await click('scan-qr');
            await expectStatus('output', 'Camera access denied. Allow camera access in Firefox or choose Show QR code.');
            await driver.wait(until.elementIsVisible(await find('#show-qr')), 3000);
            assert(await driver.executeScript(`
                return window.testCameraRequests === 1 && document.querySelector('#camera').hidden &&
                    !document.querySelector('#preview').srcObject && !window.testCameraTracks.length;
            `));
            // Cancel must restore pairing even if the permission prompt never resolves.
            await click('scan-qr');
            await driver.wait(() => driver.executeScript('return window.testCameraRequests === 2'), 3000);
            await click('cancel-scan');
            await driver.wait(until.elementIsVisible(await find('#show-qr')), 3000);
            assert(await driver.executeScript("return document.querySelector('#camera').hidden && !window.testCameraTracks.length"));
            console.log('PASS Firefox: camera denial and cancellation restore pairing');
            await click('scan-qr');
        }
        async function enroll({ delegated = false, mode = 'paste', remember = false } = {}) {
            await switchTo(app);
            await expectStatus('output', 'Vault unlocked');
            assert.equal(await (await find('#site')).getText(), login);
            let text, png;
            if (mode === 'Owner QR') {
                await click('invite');
                png = await captureQr('owner-qr');
            } else if (mode === 'paste') {
                await click('invite');
                const invitation = await find('textarea');
                await driver.wait(until.elementIsVisible(invitation), 5000);
                text = await invitation.getAttribute('value');
                assert(text.length > 0);
            }
            const clientTab = await newTab(demo || client + '/join');
            if (demo) {
                await expectDemoReady();
                initialStorage = await storage();
                assert.deepEqual(initialStorage, { databases: [], local: 0, session: 0 });
                assert(!(await (await find('#remember')).isSelected()));
                if (mode === 'browser QR') await rejectWithoutAutofill(clientTab);
                if (remember) await click('remember');
            }
            assert.equal(await (await find('#site')).getText(), demo || login);
            if (mode === 'browser QR') await scanBrowserQr(clientTab);
            else if (mode === 'Owner QR') await scanOwnerQr(png);
            else {
                if (demo) await (await find('#manual summary')).click();
                await driver.executeScript('document.querySelector("textarea").value = arguments[0]', text);
                await click('join');
            }
            await expectStatus('output', 'Compare both codes');
            if (demo) assert(await driver.executeScript(`
                const owner = document.querySelector('#owner-details');
                return !owner.hidden && /^Network owner · Lab owner · [0-9a-f]{10}$/.test(owner.textContent);
            `), 'The browser must see the verified network owner before confirming');
            if (mode === 'browser QR') assert(await driver.executeScript(`
                const qr = document.querySelector('#browser-qr');
                return qr.hidden && !qr.hasAttribute('src');
            `), 'The browser QR must be cleared before comparison');
            if (mode === 'Owner QR') assert(await driver.executeScript(`
                const tracks = window.testCameraTracks;
                return tracks.length === 1 && tracks[0].readyState === 'ended'
                    && !document.querySelector('video')?.srcObject;
            `), 'The camera must be released before comparison');
            const code = await (await find('code')).getText();
            assert(code.length > 0);
            await switchTo(app);
            await expectStatus('output', 'Compare both codes');
            if (mode === 'Owner QR') assert(await driver.executeScript(`
                const qr = document.querySelector('#owner-qr');
                return qr.hidden && !qr.hasAttribute('src');
            `), 'The owner QR must be cleared before comparison');
            assert.equal(await (await find('code')).getText(), code);
            await click('matches');
            await switchTo(clientTab);
            await click('matches');
            if (demo) {
                await expectStatus('output', paired);
                if (mode === 'browser QR') console.log('PASS Firefox: disabled Autofill via Mesh, hint and fresh QR retry');
                assert(await driver.executeScript(`
                    const owner = document.querySelector('#owner-details');
                    return owner.hidden && !owner.textContent && !document.querySelector('code').textContent;
                `), 'Clear owner details and comparison code after pairing');
                assert.equal(await (await find('textarea')).getAttribute('value'), '');
                return clientTab;
            }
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
        if (!demo && !delegatedOnly) {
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
            const join = await enroll({ delegated: true });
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
            const empty = "return [...document.querySelectorAll('form input')].every(input => !input.value)";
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
                    && document.querySelector('form input').value==='demo@example.test' && typeof window.GM==='undefined'`));
            } else assert(await driver.executeScript(empty));
            await switchTo(popup);
            await driver.close();
            if (choice === 'allow') {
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
            }
            for (const tab of [join, approver, ...offline ? [] : [app]]) {
                await switchTo(tab);
                await driver.close();
            }
            await switchTo(form);
            console.log('PASS Firefox + Violentmonkey → Headless → Member:', choice, offline ? '(owner offline)' : '');
        }
        async function direct(mode, remember = false) {
            app = await newTab(provider + '/direct');
            const join = await enroll({ mode, remember });
            const empty = "return [...document.querySelectorAll('form input')].every(input => !input.value)";
            const expectOnline = async () => {
                await driver.wait(async () => (await (await find('#device-hint')).getText()).endsWith(' · Online'),
                    12000, 'Owner must answer a signed presence check');
            };
            const lookup = mode !== 'paste';
            assert(!(await (await find('#provider')).isDisplayed()));
            const checkPairing = async () => {
                assert.match(await (await find('#browser-key')).getText(), /^Connect browser · [0-9a-f]{10}$/);
                assert.equal(await (await find('#entry-url')).getText(), demo);
                assert(!(await (await find('#refresh-providers')).isDisplayed()), 'Recovery stays collapsed with a valid directory');
                if (!remember) {
                    await expectStatus('#reset', 'Reset');
                    assert.deepEqual(await storage(), initialStorage);
                    return;
                }
                await expectStatus('#reset', 'Forget this browser');
                assert.deepEqual(await storage(), { databases: [['keewebx.connect.demo.v1', 1]], local: 0, session: 0 });
                // Return a boolean only. Never transfer keys or records to WebDriver.
                assert(await driver.executeAsyncScript(`
                    const done = arguments[0];
                    const open = indexedDB.open('keewebx.connect.demo.v1');
                    open.onsuccess = () => {
                        const db = open.result;
                        const read = db.transaction('pairing').objectStore('pairing').get('browser');
                        read.onsuccess = () => {
                            db.close();
                            const { profile, providers } = read.result;
                            done(Object.keys(read.result).sort().join() === 'profile,providers' &&
                                Object.keys(profile).sort().join() === 'keys,link' &&
                                profile.keys.privateKey instanceof CryptoKey && !profile.keys.privateKey.extractable &&
                                providers.length === 1 && providers[0] === profile.link.ownerKey &&
                                !/demo-only-123|demo@example|provider-only-demo-field/.test(JSON.stringify(read.result)));
                        };
                    };
                `));
            };
            await checkPairing();
            await click('entry-url');
            assert.equal(await driver.executeScript('return window.getSelection().toString()'), demo,
                'One click must select the exact URL without a trailing space or newline');
            if (remember) {
                await driver.navigate().refresh();
                await expectStatus('output', paired);
                await checkPairing();
            }
            await switchTo(app);
            await expectStatus('output', 'Listening');
            if (lookup) {
                await click('lookup');
                await expectStatus('output', 'Lookup enabled');
            }
            await switchTo(join);
            if (remember) {
                await (await find('#device-recovery summary')).click();
                await click('refresh-providers');
                await expectStatus('output', paired);
            }
            if (!lookup) {
                await click('legacy-mode');
                await expectOnline();
            }
            await driver.executeScript("document.querySelector('#fill').click()");
            await expectStatus('output', paired);
            // Keep only counts and a boolean. No login or message payload goes back to the driver.
            await driver.executeScript(`
                window.safety = { clicks: 0, writes: 0, clean: true };
                window.addEventListener('message', event => {
                    if (event.source !== window) return;
                    const marker = event.data === 'keewebx/connect/demo/request/1' &&
                        event.origin === location.origin && event.ports.length === 1;
                    window.safety.clean &&= marker;
                    if (marker) window.safety.clicks++;
                });
                document.querySelector('form').addEventListener('input', event => {
                    window.safety.clean &&= event.data === null;
                    window.safety.writes++;
                });
            `);
            async function choose(cancel = false) {
                await click('fill');
                if (!lookup) return;
                await expectStatus('output', 'Choose a login.');
                assert(await driver.executeScript(empty));
                assert(await driver.executeScript(`
                    return document.activeElement === document.getElementById('choices') &&
                        !document.activeElement.shadowRoot &&
                        !/demo@example|Demo login|Connect lab|demo-only-123/.test(document.body.innerText)
                `), 'The focused picker must not copy account metadata into the form document');
                if (cancel) {
                    await click('cancel-fill');
                    await expectStatus('output', 'Request cancelled.');
                    assert(await driver.executeScript(empty));
                } else await driver.actions().sendKeys(Key.ENTER).perform();
            }
            if (remember) {
                await choose(true);
                assert(await driver.executeScript('return safety.clicks === 1 && safety.clean && !safety.writes'));
                // Replaying the public marker without a fresh trusted click must not start discovery.
                assert(await driver.executeAsyncScript(`
                    const done = arguments[0], ports = new MessageChannel();
                    let replied = false;
                    ports.port1.onmessage = () => { replied = true; };
                    window.postMessage('keewebx/connect/demo/request/1', location.origin, [ports.port2]);
                    setTimeout(() => {
                        ports.port1.close();
                        done(!replied && !document.getElementById('fill').disabled && safety.clicks === 2);
                    }, 200);
                `));
                await expectStatus('output', 'Request cancelled.');

                // A browser autofill can change a value property without an input
                // event or DOM mutation. A stale search must not wait for the 45s
                // fill deadline or write over the field.
                await driver.executeScript(`
                    const status = document.getElementById('output');
                    const observer = new MutationObserver(() => {
                        if (!status.textContent.startsWith('Checking')) return;
                        observer.disconnect();
                        setTimeout(() => { document.getElementById('username').value = 'changed'; }, 0);
                    });
                    observer.observe(status, { childList: true });
                `);
                await click('fill');
                await expectStatus('output', 'The browser stopped the fill. Keep this page open and both fields empty, then try again.');
                assert(await driver.executeScript(`
                    const user = document.getElementById('username');
                    const intact = user.value === 'changed' && !document.getElementById('password').value;
                    user.value = '';
                    return intact && !document.getElementById('fill').disabled && !safety.writes;
                `));
            }
            let writes = 0;
            const choices = remember ? ['allow', 'deny', 'allow'] : mode === 'Owner QR' ? ['allow', 'revoke'] : ['allow'];
            for (const choice of choices) {
                assert(await driver.executeScript(empty));
                await choose();
                await expectStatus('output', 'Waiting for approval');
                assert(!(await (await find('#fill')).isEnabled()), 'Only one pending request at a time');
                await switchTo(app);
                await driver.wait(until.elementIsVisible(await find('#allow')), 24000);
                assert.equal(await (await find('strong')).getText(), login);
                assert.equal(await (await find('span')).getText(), 'demo@example.test');
                if (lookup) assert.equal(await (await find('#approval bdi')).getText(), 'Demo login · Connect lab');
                await click(choice);
                if (choice === 'revoke') {
                    await driver.wait(until.elementIsNotVisible(await find('#approval')), 6000);
                    assert(!(await (await find('#revoke')).isEnabled()));
                }
                await switchTo(join);
                if (choice === 'allow') {
                    await expectStatus('output', 'Filled. Review the test login.');
                    writes += 2;
                    assert(await driver.executeScript('return safety.clean && safety.writes === arguments[0]', writes));
                    assert(!(await (await find('#fill')).isEnabled()), 'Clear the filled credentials before another request');
                    assert(await driver.executeScript(`return document.querySelector('#password').value==='demo-only-123'
                        && document.querySelector('#username').value==='demo@example.test' && typeof window.GM==='undefined'`));
                    if (mode === 'paste') {
                        // A navigation must clear sensitive fields even if the user has not clicked Clear.
                        // Carry only a boolean result to a clean document on the same disposable origin.
                        await driver.executeScript(`window.addEventListener('pagehide', () => {
                            window.name = ['username', 'password', 'invitation'].every(id =>
                                document.getElementById(id).value === '') ? 'cleared' : 'retained';
                        }, { once: true })`);
                        await driver.get(login + '/');
                        assert.equal(await driver.executeScript('return window.name'), 'cleared');
                        assert.deepEqual(await storage(), initialStorage);
                        break;
                    }
                    await click('clear');
                    await expectStatus('output', paired);
                } else if (choice === 'revoke') {
                    await driver.wait(until.elementIsEnabled(await find('#fill')), 24000);
                    assert.match(await (await find('output')).getText(), /^(Request declined|The connection to the selected device did not finish)/);
                } else {
                    await expectStatus('output', 'Request declined or no longer available. No login was shared.');
                    assert(await driver.executeScript("return document.querySelector('#fill-help').open"));
                    assert(await (await find('#fill')).isEnabled(), 'Denial must allow a fresh request');
                }
                assert(await driver.executeScript(empty));
                assert(await driver.executeScript('return safety.clean && safety.writes === arguments[0]', writes));
                await checkPairing();
            }
            if (remember) {
                for (const change of ['replace', 'navigate']) {
                    await choose();
                    await expectStatus('output', 'Waiting for approval');
                    await switchTo(app);
                    await driver.wait(until.elementIsVisible(await find('#allow')), 24000);
                    await switchTo(join);
                    if (change === 'replace') {
                        await driver.executeScript(`
                            const field = document.getElementById('password');
                            field.replaceWith(field.cloneNode());
                        `);
                        await driver.wait(until.elementIsEnabled(await find('#fill')), 6000);
                    } else {
                        await driver.executeScript("location.hash = 'other-document'");
                        await expectStatus('output', 'Session ended');
                    }
                    await switchTo(app);
                    await driver.wait(until.elementIsNotVisible(await find('#approval')), 12000);
                    await switchTo(join);
                    assert(await driver.executeScript(empty));
                    assert(await driver.executeScript('return safety.clean && safety.writes === arguments[0]', writes));
                    if (change === 'navigate') {
                        await driver.get(demo);
                        await driver.navigate().refresh();
                        await expectStatus('output', paired);
                        await checkPairing();
                    }
                }
                console.log('PASS Firefox: replay, field replacement, changed URL and message isolation');
            }
            if (mode === 'paste') await driver.get(demo);
            else {
                const reset = await find('#reset');
                await reset.click();
                await driver.wait(until.stalenessOf(reset), 8000);
            }
            await expectDemoReady();
            assert.deepEqual(await storage(), initialStorage);
            await driver.close();
            await switchTo(app);
            await driver.close();
            await switchTo(form);
            console.log('PASS Firefox + Violentmonkey:', lookup ? 'account picker' : 'fill-only', mode, remember ?
                '(remember, reload, directory refresh, allow/deny/allow, clear and forget)' :
                mode === 'paste' ? '(allow, clear on navigation)' : '(allow, clear, revoke during approval and reset without persistence)');
        }
        if (demo) {
            await direct('browser QR', true);
            await direct('Owner QR');
            await direct('paste');
        } else if (!process.argv.includes('--direct-only')) {
            for (const choice of ['allow', 'deny', 'revoke']) await delegated(choice);
        }
    } finally {
        try { if (driver) await driver.quit(); } finally { lab.kill(); }
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
