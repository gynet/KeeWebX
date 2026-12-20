import { expect, test } from 'bun:test';
import { defaultPaletteCSS, launchSurface, manifestPath, palettePath } from '../default-palette-css';

test('first paint uses the runtime Default palette in both color schemes', async () => {
    expect(await Bun.file(palettePath).text()).toBe(defaultPaletteCSS());
    expect(await Bun.file(manifestPath).json()).toMatchObject({
        theme_color: launchSurface, background_color: launchSurface
    });
});
