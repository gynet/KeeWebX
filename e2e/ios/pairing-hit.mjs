import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { By, until } from 'selenium-webdriver';

// Issue #38 reproduction: after a "message" component appears in the pairing
// view, button tap areas reportedly shift UP relative to the visual buttons
// in iOS Safari/PWA. Chromium emulation proved message insertion shifts
// layout and resets .settings scrollTop, but could not reproduce paint/hit
// desync. This scenario measures, in real Safari:
//   1. elementFromPoint hit band vs visual band for each visible button
//      (probe offsets -60..+60px around the visual center), and
//   2. native WebDriver taps at the visual center across message-insertion
//      transitions (choices -> QR -> relay error -> choices).
// Loopback only: relays are set to wss://127.0.0.1:9 (dead port) and STUN
// cleared BEFORE enabling device sync, so no external relay is contacted.
// A final synthetic block replicates pairing.tsx DOM structure for the
// progress-message and code-match states that need a live peer; it is
// labeled synthetic in every record.

const records = [];

function log(record) {
    records.push(record);
    console.log('HIT-AUDIT', JSON.stringify(record));
}

async function audit(driver, label) {
    const data = await driver.executeScript(`
        const scroller = document.querySelector('.extensions-page .settings, .settings');
        const header = document.querySelector('.settings__header');
        const describe = el => el ? {
            tag: el.tagName.toLowerCase(),
            cls: typeof el.className === 'string' ? el.className : '',
            text: (el.innerText || el.textContent || '').trim().slice(0, 60)
        } : null;
        const targets = [];
        const seen = new Set();
        const add = el => { if (el && !seen.has(el)) { seen.add(el); targets.push(el); } };
        add(document.querySelector('.settings__phone-back'));
        document.querySelectorAll('.settings__header button, .device-sync button, .device-sync__toggle input')
            .forEach(add);
        const buttons = [];
        for (const el of targets) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            const cx = rect.x + rect.width / 2;
            const cy = rect.y + rect.height / 2;
            const inView = cy >= 0 && cy <= innerHeight && cx >= 0 && cx <= innerWidth;
            const hit = inView ? document.elementFromPoint(cx, cy) : null;
            // Probe the vertical hit band: offsets from visual center where
            // elementFromPoint still lands inside this element.
            let hitTop = null, hitBottom = null;
            if (inView) {
                for (let dy = -80; dy <= 80; dy += 4) {
                    const y = cy + dy;
                    if (y < 0 || y > innerHeight) continue;
                    const probe = document.elementFromPoint(cx, y);
                    if (probe && el.contains(probe)) {
                        if (hitTop === null) hitTop = dy;
                        hitBottom = dy;
                    }
                }
            }
            buttons.push({
                text: (el.innerText || el.getAttribute('aria-label') || el.className || '').trim().slice(0, 60),
                cls: typeof el.className === 'string' ? el.className : '',
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
                center: { x: cx, y: cy },
                inView,
                centerHit: describe(hit),
                centerHitInside: !!(hit && el.contains(hit)),
                hitBandDy: hitTop === null ? null : [hitTop, hitBottom],
                visualBandDy: [-rect.height / 2, rect.height / 2]
            });
        }
        return {
            innerWidth, innerHeight,
            visualViewport: window.visualViewport ? {
                offsetTop: visualViewport.offsetTop, offsetLeft: visualViewport.offsetLeft,
                width: visualViewport.width, height: visualViewport.height,
                scale: visualViewport.scale
            } : null,
            scrollY: window.scrollY,
            scroller: scroller ? {
                cls: scroller.className, scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight
            } : null,
            header: header ? (() => { const r = header.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height }; })() : null,
            pair: (() => { const p = document.querySelector('.device-sync__pair');
                if (!p) return null; const r = p.getBoundingClientRect();
                return { x: r.x, y: r.y, width: r.width, height: r.height,
                    text: (p.innerText || '').trim().slice(0, 200) }; })(),
            buttons
        };
    `);
    log({ kind: 'audit', label, at: new Date().toISOString(), ...data });
    return data;
}

// Native tap = WebDriver element click: safaridriver taps the element's
// in-view center point. Buttons under test are already in the viewport, so
// the driver should not scroll; scrollTop is recorded before/after to prove
// it. (The W3C actions pointer API errors out on safaridriver: run
// 51525046882, all three actions taps failed with WebDriverError.)
async function nativeTap(driver, label, locator, expectedCenter) {
    const record = { kind: 'native-tap', label, expectedCenter, at: new Date().toISOString() };
    try {
        const element = await driver.findElement(locator);
        record.scrollTopBefore = await driver.executeScript(`
            const s = document.querySelector('.extensions-page .settings, .settings');
            return s ? s.scrollTop : null;`);
        await element.click();
        record.ok = true;
        record.scrollTopAfter = await driver.executeScript(`
            const s = document.querySelector('.extensions-page .settings, .settings');
            return s ? s.scrollTop : null;`);
    } catch (cause) {
        record.ok = false;
        record.error = String(cause && cause.message || cause).slice(0, 300);
    }
    log(record);
    return record.ok;
}

async function waitFor(driver, label, script, timeoutMs) {
    const started = Date.now();
    for (;;) {
        const value = await driver.executeScript(script);
        if (value) {
            log({ kind: 'wait', label, ok: true, elapsedMs: Date.now() - started });
            return value;
        }
        if (Date.now() - started > timeoutMs) {
            log({ kind: 'wait', label, ok: false, elapsedMs: Date.now() - started });
            return null;
        }
        await delay(250);
    }
}

async function installTapCapture(driver) {
    await driver.executeScript(`
        window.__tapEvents = [];
        for (const type of ['touchstart', 'touchend', 'click']) {
            document.addEventListener(type, event => {
                const touch = event.changedTouches && event.changedTouches[0];
                window.__tapEvents.push({
                    type,
                    x: touch ? touch.clientX : event.clientX,
                    y: touch ? touch.clientY : event.clientY,
                    target: (event.target.innerText || event.target.className || event.target.tagName || '')
                        .toString().trim().slice(0, 60),
                    at: performance.now()
                });
            }, true);
        }
    `);
}

async function drainTapEvents(driver, label) {
    const events = await driver.executeScript(`
        const events = window.__tapEvents || [];
        window.__tapEvents = [];
        return events;
    `);
    log({ kind: 'tap-events', label, events });
    return events;
}

// WebDriver taps on a loaded simulator can become text-selection long
// presses (see demo.mjs activate()). Retry until the expected effect is
// observed, clearing any selection between attempts; every attempt's raw
// touch coordinates are captured above.
async function tapUntil(driver, label, locator, center, successScript, attempts = 4) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
        await drainTapEvents(driver, `${label}-pre-${attempt}`);
        await nativeTap(driver, `${label}-attempt-${attempt}`, locator, center);
        await delay(700);
        await drainTapEvents(driver, `${label}-attempt-${attempt}`);
        if (await driver.executeScript(successScript)) {
            log({ kind: 'note', label: `${label}-succeeded`, attempt });
            return true;
        }
        await driver.executeScript('window.getSelection()?.removeAllRanges()');
        await delay(800);
    }
    log({ kind: 'note', label: `${label}-failed-all-attempts` });
    return false;
}

function buttonCenter(auditData, textPart) {
    const button = auditData.buttons.find(b => b.text.includes(textPart));
    return button ? button.center : null;
}

export async function runPairingHit({ driver, visible, activate, capture }) {
    try {
        // Setup: fresh profile start screen -> Pair a device (DOM activation;
        // native taps are reserved for the measured transitions).
        const pairing = By.xpath("//button[normalize-space(.)='Pair a device']");
        await activate(await driver.wait(until.elementLocated(pairing), 30000));
        const toggle = await visible('.device-sync__toggle input');
        capture('hit-01-pairing-entry');
        await audit(driver, 'entry-disabled');

        // Loopback-only network BEFORE enabling: dead relay port, no STUN.
        await driver.executeScript(`
            const areas = document.querySelectorAll('.device-sync__network textarea');
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            const set = (el, value) => {
                setter.call(el, value);
                el.dispatchEvent(new InputEvent('input', { bubbles: true }));
            };
            set(areas[0], 'wss://127.0.0.1:9');
            set(areas[1], '');
            return [areas[0].value, areas[1].value];
        `);
        await delay(300);
        await activate(toggle);
        const choices = await waitFor(driver, 'choices-visible',
            `return !!document.querySelector('.device-sync__choices button')`, 15000);
        if (!choices) {
            capture('hit-failure-no-choices');
            await audit(driver, 'no-choices');
            throw new Error('Pairing choices did not appear after enabling with loopback relay');
        }
        await delay(500);
        capture('hit-02-choices');
        const choicesAudit = await audit(driver, 'choices');
        await installTapCapture(driver);

        // Transition 1: native tap at Invite visual center -> QR state
        // (message + QR image + Download + Cancel insert).
        const inviteCenter = buttonCenter(choicesAudit, 'Invite device');
        log({ kind: 'note', label: 'tap-invite', center: inviteCenter });
        const qr = await tapUntil(driver, 'invite-center',
            By.xpath("//div[contains(@class,'device-sync__choices')]//button[contains(.,'Invite device')]"),
            inviteCenter,
            `return !!document.querySelector('.device-sync__pair img')`);
        await delay(500);
        capture('hit-03-after-invite-tap');
        const qrAudit = await audit(driver, qr ? 'qr' : 'after-invite-no-qr');

        if (qr) {
            // Scroll the settings container to the bottom, then re-audit:
            // sticky header + max scroll is where Chromium saw coverage.
            await driver.executeScript(`
                const s = document.querySelector('.extensions-page .settings, .settings');
                if (s) s.scrollTop = s.scrollHeight;
                return s ? s.scrollTop : null;
            `);
            await delay(600);
            capture('hit-04-qr-bottom');
            await audit(driver, 'qr-bottom');
        }

        // Transition 2: dead relay -> error message insertion, back to choices.
        const errored = await waitFor(driver, 'relay-error-or-choices', `
            const alert = document.querySelector('.device-sync [role="alert"]');
            const choices = document.querySelector('.device-sync__choices button');
            return alert ? 'alert: ' + alert.textContent.trim().slice(0, 120)
                : choices ? 'choices' : null;
        `, 45000);
        await delay(500);
        capture('hit-05-after-relay-failure');
        const errorAudit = await audit(driver, 'after-relay-failure');
        log({ kind: 'note', label: 'relay-outcome', outcome: errored });

        // If still busy (QR state persisted), native-tap Cancel at center.
        const cancelCenter = buttonCenter(errorAudit, 'Cancel');
        if (cancelCenter && !errored) {
            await tapUntil(driver, 'cancel-center',
                By.xpath("//div[contains(@class,'device-sync__pair')]//button[normalize-space(.)='Cancel']"),
                cancelCenter,
                `return !!document.querySelector('.device-sync__choices button')`);
            await delay(500);
            capture('hit-06-after-cancel-tap');
            await audit(driver, 'after-cancel');
        }

        // Synthetic complement: exact pairing.tsx busy-state structure for
        // the progress-message and code-match states (need a live peer in
        // the real flow). Labeled synthetic; scroll container and Safari
        // hit-testing are real.
        await driver.executeScript(`
            const pair = document.querySelector('.device-sync__pair');
            pair.innerHTML =
                '<p>Open Mesh on your other device and scan this code or use the invitation file. It expires in 10 minutes.</p>' +
                '<img width="427" height="427" alt="Private pairing code">' +
                '<button type="button" class="pill" id="synth-download">Download invitation</button>' +
                '<button type="button" class="pill" id="synth-cancel">Cancel</button>';
            window.__synthClicks = [];
            pair.querySelectorAll('button').forEach(b =>
                b.addEventListener('click', () => window.__synthClicks.push(b.id)));
            const s = document.querySelector('.extensions-page .settings, .settings');
            if (s) s.scrollTop = s.scrollHeight;
        `);
        await delay(600);
        capture('hit-07-synth-qr-bottom');
        await audit(driver, 'synthetic-qr-bottom');

        // Insert the progress message above the QR text (real structure:
        // {progress && <p role="status">} before the Open Mesh paragraph).
        await driver.executeScript(`
            const pair = document.querySelector('.device-sync__pair');
            const message = document.createElement('p');
            message.setAttribute('role', 'status');
            message.textContent = 'Device found. Connecting directly\\u2026';
            pair.insertBefore(message, pair.firstChild);
        `);
        await delay(600);
        capture('hit-08-synth-progress-message');
        const progressAudit = await audit(driver, 'synthetic-progress-inserted');

        // Native tap at synthetic Cancel visual center after insertion.
        const synthCancel = buttonCenter(progressAudit, 'Cancel');
        if (synthCancel) {
            await tapUntil(driver, 'synthetic-cancel-center', By.css('#synth-cancel'), synthCancel,
                `return (window.__synthClicks || []).includes('synth-cancel')`);
            const clicks = await driver.executeScript('return window.__synthClicks');
            log({ kind: 'note', label: 'synthetic-cancel-clicks', clicks });
        }

        // Replace with code-match state (content shrinks: scroll clamp/reset
        // territory), audit, then native-tap Codes match at visual center.
        await driver.executeScript(`
            const pair = document.querySelector('.device-sync__pair');
            pair.innerHTML =
                '<p>Check that both devices show the same code.</p>' +
                '<strong class="device-sync__code" role="status">12345 67890</strong>' +
                '<button type="button" class="pill pill--tinted" id="synth-match">Codes match. Pair devices</button>' +
                '<button type="button" class="pill" id="synth-cancel2">Cancel</button>';
            window.__synthClicks = [];
            pair.querySelectorAll('button').forEach(b =>
                b.addEventListener('click', () => window.__synthClicks.push(b.id)));
        `);
        await delay(600);
        capture('hit-09-synth-code-state');
        const codeAudit = await audit(driver, 'synthetic-code-state');
        const matchCenter = buttonCenter(codeAudit, 'Codes match');
        if (matchCenter) {
            await tapUntil(driver, 'synthetic-codes-match-center', By.css('#synth-match'), matchCenter,
                `return (window.__synthClicks || []).includes('synth-match')`);
            const clicks = await driver.executeScript('return window.__synthClicks');
            log({ kind: 'note', label: 'synthetic-match-clicks', clicks });
            capture('hit-10-synth-after-match-tap');
            await audit(driver, 'synthetic-after-match-tap');
        }

        // Final: native tap on the settings back button (user reports it
        // also drifts). Success = pairing view leaves the screen.
        const left = await tapUntil(driver, 'back-center',
            By.css('.settings__header button[aria-label="Back to vault"]'), null,
            `return !document.querySelector('.device-sync__pair')`);
        await delay(500);
        capture('hit-11-after-back-tap');
        log({ kind: 'note', label: 'back-tap-outcome', leftPairingView: !!left });
    } finally {
        writeFileSync('test-results/ios/hit-audit.json', JSON.stringify(records, null, 2));
        console.log('hit-audit.json records:', records.length);
    }
}
