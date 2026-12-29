import { activateVaultUtility } from './vault-utilities';
import { test, expect } from '@playwright/test';
import * as kdbx from '../../core/db/lib';
import { argon2 } from '../../core/db/test/test-support/argon2';

const password = 'Language fixture password';
const title = 'Settings $& {} <script> untouched';
for (const width of [1280, 320]) test.describe(`language ${width}`, () => {
    test.use({ locale: 'de-DE', viewport: { width, height: 900 } });
    test('English is the default and saved language choices preserve data and drafts', async ({ page }) => {
        kdbx.CryptoEngine.setArgon2Impl(argon2);
        const db = kdbx.Kdbx.create(new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)), 'Untranslated vault');
        db.header.kdfParameters!.set('M', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(32 * 1024));
        db.header.kdfParameters!.set('I', kdbx.VarDictionary.ValueType.UInt64, kdbx.Int64.from(2));
        const original = db.createEntry(db.getDefaultGroup());
        original.tags = ['geo:ozbekston', 'Settings'];
        original.times.creationTime = new Date('2024-02-19T14:32:20Z');
        original.fields.set('Title', title); original.fields.set('UserName', 'Username');
        original.fields.set('Password', kdbx.ProtectedValue.fromString('NotTranslatedSecret'));
        original.fields.set('CustomName', kdbx.ProtectedValue.fromString('$& {} <b>protected</b>'));
        await page.goto('/next.html');
        await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
        await expect(page.getByRole('button', { name: 'Try the demo', exact: true })).toBeVisible();
        await activateVaultUtility(page, 'Settings', { start: true });
        await expect(page.locator('#setting-locale')).toHaveValue('en-US');
        await page.locator('#setting-locale').selectOption('');
        await expect(page.locator('html')).toHaveAttribute('lang', 'de-DE');
        await page.reload();
        await expect(page.getByRole('button', { name: 'Demo ausprobieren', exact: true })).toBeVisible();
        await page.locator('#open-file-input').setInputFiles({ name: 'language.kdbx', mimeType: 'application/octet-stream', buffer: Buffer.from(await db.save()) });
        await page.locator('#password').fill(password); await page.locator('#unlock').click();
        await page.locator('.entry-row').filter({ hasText: title }).click();
        await expect(page.locator('#entry-title')).toHaveText(title);
        const created = await page.evaluate(timestamp => new Intl.DateTimeFormat('de-DE', {
            dateStyle: 'medium', timeStyle: 'medium'
        }).format(timestamp), original.times.creationTime.getTime());
        await expect(page.locator('.entry-metadata dt').filter({ hasText: /^Erstellt$/ }).locator('xpath=following-sibling::dd[1]')).toHaveText(created);
        await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
        const notes = page.locator('.entry-editor textarea');
        // Move focus away from the editor's initial title field before typing.
        await notes.click();
        await expect(notes).toBeFocused();
        await notes.fill('Draft $& {} <script> remains literal');
        await expect(notes).toHaveValue('Draft $& {} <script> remains literal');
        await activateVaultUtility(page, 'Einstellungen', { browseName: 'Tresor durchsuchen' });
        await page.locator('#setting-locale').selectOption('es-ES');
        await expect(page.getByRole('heading', { name: 'Ajustes', exact: true })).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('lang', 'es-ES');
        await page.getByRole('button', { name: 'Volver a la caja fuerte', exact: true }).filter({ visible: true }).click();
        await expect(notes).toHaveValue('Draft $& {} <script> remains literal');
        const tags = page.locator('.entry-editor').getByLabel('Etiquetas', { exact: true });
        await expect(tags).toHaveValue('geo:ozbekston, Settings');
        await expect(tags).toHaveAccessibleDescription(/comas .*puntos y coma .*geo:Paris/);
        await activateVaultUtility(page, 'Ajustes', { browseName: 'Explorar caja fuerte' });
        await page.locator('#setting-locale').selectOption('fr-FR');
        await expect(page.getByRole('heading', { name: 'Paramètres', exact: true })).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('lang', 'fr-FR');
        await page.screenshot({ path: test.info().outputPath(`language-fr-${width}.png`) });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.getByRole('button', { name: 'Retour au coffre', exact: true }).filter({ visible: true }).click();
        await expect(notes).toHaveValue('Draft $& {} <script> remains literal');
        await page.locator('.entry-editor').getByRole('button', { name: 'Enregistrer', exact: true }).click();
        await expect(page.locator('#entry-title')).toHaveText(title);
        await activateVaultUtility(page, 'Paramètres', { browseName: 'Parcourir le coffre' });
        await page.getByRole('tab', { name: 'Base de données', exact: true }).click();
        const pending = page.waitForEvent('download'); await page.getByRole('button', { name: 'Télécharger le KDBX', exact: true }).click();
        const stream = await (await pending).createReadStream(); if (!stream) throw new Error('Missing encrypted file');
        const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks); expect(bytes.includes(Buffer.from('NotTranslatedSecret'))).toBe(false);
        const reopened = await kdbx.Kdbx.load(new Uint8Array(bytes).buffer, new kdbx.Credentials(kdbx.ProtectedValue.fromString(password)));
        const entries = [...reopened.getDefaultGroup().allEntries()]; expect(entries).toHaveLength(1);
        expect(entries[0].uuid.id).toBe(original.uuid.id); expect(entries[0].fields.get('Title')).toBe(title);
        expect(entries[0].fields.get('UserName')).toBe('Username'); expect(entries[0].fields.get('Notes')).toBe('Draft $& {} <script> remains literal');
        expect(entries[0].tags).toEqual(original.tags);
        expect(entries[0].fields.get('Password')).toBeInstanceOf(kdbx.ProtectedValue);
        expect((entries[0].fields.get('CustomName') as kdbx.ProtectedValue).getText()).toBe('$& {} <b>protected</b>');
        await page.getByRole('button', { name: 'Retour au coffre', exact: true }).filter({ visible: true }).click();
        await activateVaultUtility(page, 'Verrouiller', { browseName: 'Parcourir le coffre' });
        await expect(page.locator('#password')).toBeVisible(); await page.reload();
        await expect(page.locator('html')).toHaveAttribute('lang', 'fr-FR');
        await page.locator('#password').fill(password); await page.locator('#unlock').click();
        await expect(page.locator('.entry-row')).toHaveCount(1);
        await activateVaultUtility(page, 'Paramètres', { browseName: 'Parcourir le coffre' });
        await expect(page.locator('#setting-locale')).toHaveValue('fr-FR');
        await page.locator('#setting-locale').selectOption('en-US');
        await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
        await page.locator('#setting-locale').selectOption('');
        await expect(page.getByRole('heading', { name: 'Einstellungen', exact: true })).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('lang', 'de-DE');
    });
});

for (const width of [1280, 320]) test.describe(`Spanish pack ${width}`, () => {
    test.use({ locale: 'es-MX', viewport: { width, height: 800 }, hasTouch: width === 320 });
    test('the installed extension and Appearance share a persistent language preference', async ({ page }) => {
        await page.goto('/next.html');
        await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
        await activateVaultUtility(page, 'Extensions', { start: true, touch: width === 320 });
        const languages = page.getByRole('button', { name: 'Languages', exact: true });
        await languages.click();
        const selector = page.locator('#extension-locale');
        await expect(selector).toHaveValue('en-US');
        await expect(selector.locator('option[value="es-ES"]')).toHaveText('Español (España) · Install');
        await selector.selectOption('es-ES');
        await expect(page.locator('html')).toHaveAttribute('lang', 'es-ES');
        await expect(page.getByRole('heading', { name: 'Idiomas', exact: true })).toBeVisible();
        await expect(selector).toHaveAccessibleName('Idioma');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: test.info().outputPath(`es-extension-${width}.png`) });
        await page.reload();
        await expect(page.getByRole('button', { name: 'Probar la demo', exact: true })).toBeVisible();
        await activateVaultUtility(page, 'Ajustes', { start: true, touch: width === 320 });
        const preference = page.locator('#setting-locale');
        await expect(preference).toHaveValue('es-ES');
        await expect(preference).toHaveAccessibleName('Idioma');
        expect(await preference.evaluate((select: HTMLSelectElement) => {
            const style = getComputedStyle(select);
            const context = document.createElement('canvas').getContext('2d')!;
            context.font = style.fontSize + ' ' + style.fontFamily;
            return context.measureText(select.selectedOptions[0].text).width <=
                select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        })).toBe(true);
        await page.screenshot({ path: test.info().outputPath(`es-settings-${width}.png`) });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await preference.selectOption('en-US');
        await expect(page.locator('html')).toHaveAttribute('lang', 'en-US');
        await preference.selectOption('');
        await expect(page.getByRole('heading', { name: 'Ajustes', exact: true })).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('lang', 'es-ES');
        await expect(preference).toHaveValue('');
    });
});

test.describe('Upgrading from bundled translations', () => {
    test.use({ locale: 'es-MX' });
    for (const [choice, expected] of [['de-DE', 'de-DE'], [null, 'es-ES']] as const) {
        test('downloads only the former preference on upgrade and keeps it when pack downloads are blocked · ' + expected, async ({ page }) => {
            await page.addInitScript(value => {
                if (!localStorage.getItem('appSettings')) localStorage.setItem('appSettings', JSON.stringify({ locale: value }));
            }, choice);
            const downloads: string[] = [];
            page.on('request', request => {
                const url = new URL(request.url());
                if (url.pathname.endsWith('.kwx.json')) downloads.push(url.pathname);
            });
            await page.goto('/next.html');
            await expect(page.locator('html')).toHaveAttribute('lang', expected);
            expect(downloads).toHaveLength(1);
            await page.route('**/official-packs/**', route => route.abort());
            await page.reload();
            await expect(page.locator('html')).toHaveAttribute('lang', expected);
            expect(await page.evaluate(() => JSON.parse(localStorage.getItem('appSettings')!).locale)).toEqual(choice);
            expect(downloads).toHaveLength(1);
        });
    }
});
