// The App and login page are separate Firefox windows in a disposable profile.
// Use the real inline control, a manager value change and the actual page key.
const assert = require('node:assert/strict');
const { By, until } = require('selenium-webdriver');

module.exports = async function exerciseModes({ driver, form, client, login, empty }) {
    const switchTo = handle => driver.switchTo().window(handle);
    const slot = '#keewebx-connect-userscript-settings';
    const method = 'select[data-connect-method]';
    const web = '#keewebx-userscript-connect';
    const mesh = '#kwx-connect';
    async function launcher(expected) {
        await switchTo(form);
        await driver.wait(() => driver.executeScript(`
            const [expected, web, mesh] = arguments;
            return document.querySelectorAll(web + ',' + mesh).length === 1 &&
                !!document.querySelector(expected);
        `, expected, web, mesh), 8000, 'Expected one active launcher: ' + expected);
        if (expected === web) {
            const root = await (await driver.findElement(By.css(web))).getShadowRoot();
            const button = await root.findElement(By.css('[data-action="toggle"]'));
            await driver.wait(until.elementIsVisible(button), 4000, 'Web Tab key is visible');
        }
        assert(await empty(), 'Changing mode must not fill or submit');
    }

    await switchTo(form);
    await driver.get(login + '/signin');
    await launcher(web);
    // A login site offering its own fake settings mount cannot change the provider.
    await driver.executeScript(`
        document.body.insertAdjacentHTML('beforeend',
            '<div id="keewebx-connect-userscript-settings"><select data-connect-method><option value="mesh">Mesh</option></select></div>');
        document.querySelector(arguments[0]).dispatchEvent(new Event('change', { bubbles: true }));
        window.initialDocument = true;
    `, method);
    await driver.switchTo().newWindow('window');
    const app = await driver.getWindowHandle();
    await driver.get(client + '/app');
    const settings = await driver.wait(until.elementLocated(By.css(slot)), 5000);
    const root = await driver.wait(() => settings.getShadowRoot().catch(() => null), 7000,
        'The official App must host the isolated Connect settings');
    const select = await driver.wait(async () => (await root.findElements(By.css(method)))[0],
        7000, 'Missing connection method selector');
    assert.equal(await select.getProperty('value'), 'web-tab', 'A fresh install defaults to Web Tab');
    async function choose(value) {
        await switchTo(app);
        await driver.wait(until.elementIsEnabled(select), 4000);
        await select.findElement(By.css('option[value="' + value + '"]')).then(option => option.click());
        await driver.wait(async () => await select.getProperty('value') === value, 5000, 'Save method: ' + value);
        await launcher(value === 'mesh' ? mesh : web);
    }
    await choose('mesh');
    assert(await driver.executeScript('return window.initialDocument'), 'Switch the launcher without reloading the site');
    console.log('PASS unified Connect: default Web Tab, trusted Mesh opt-in, one launcher in the original document');

    return {
        async switchDuringApproval(popup) {
            await choose('web-tab');
            await driver.wait(async () => !(await driver.getAllWindowHandles()).includes(popup), 5000,
                'The previous picker must close when leaving Mesh');
            await choose('mesh');
            console.log('PASS unified Connect: mode change retired the pending picker without a fill');
        }
    };
};
