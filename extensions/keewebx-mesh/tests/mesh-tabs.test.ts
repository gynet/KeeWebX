import { expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { container } from './mesh-dom';

mock.module('app/i18n', () => ({ t: (text: string) => text }));
const { MeshTabs } = await import('../mesh-tabs');

test('a vault shortcut opens Vaults only once and keeps the next tab selection on refresh', async () => {
    const root = container();
    const show = (vaults: string) => act(() => render(h(MeshTabs, {
        setupBusy: false, initialTab: 'vaults', devices: 'Devices', vaults, settings: 'Settings'
    }), root));
    await show('Loading');
    const [devices, vaults, settings] = Array.from(root.getElementsByTagName('button'));
    expect(vaults.getAttribute('aria-selected')).toBe('true');
    expect(devices.getAttribute('aria-selected')).toBe('false');
    await act(() => settings.click());
    await show('Updated');
    expect(settings.getAttribute('aria-selected')).toBe('true');
    expect(vaults.getAttribute('aria-selected')).toBe('false');
    await act(() => render(null, root));
});

test('an active invitation keeps its panel visible until completion without remounting it', async () => {
    const root = container();
    const update = (setupBusy: boolean) => act(() => render(h(MeshTabs, {
        setupBusy, initialTab: 'vaults', devices: h('section', {}, 'Invitation'), vaults: 'Sharing', settings: 'Preferences'
    }), root));
    await update(true);
    const [devices, vaults, settings] = Array.from(root.getElementsByTagName('button'));
    const invitation = root.getElementsByTagName('section')[0];
    expect(devices.getAttribute('aria-selected')).toBe('true');
    for (const tab of [vaults, settings]) {
        expect(tab.hasAttribute('disabled')).toBe(true);
        await act(() => tab.click());
        expect(devices.getAttribute('aria-selected')).toBe('true');
    }
    await update(false);
    await act(() => settings.click());
    expect(settings.getAttribute('aria-selected')).toBe('true');
    expect((invitation.parentNode as Element).hasAttribute('hidden')).toBe(true);
    await act(() => devices.click());
    expect(root.getElementsByTagName('section')[0]).toBe(invitation);
    expect((invitation.parentNode as Element).hasAttribute('hidden')).toBe(false);
    await act(() => render(null, root));
});
