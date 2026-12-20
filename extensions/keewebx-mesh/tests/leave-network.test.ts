import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { LeaveVault } from '../leave-vaults';
import { container } from './mesh-dom';

const settings = { canRemoveLatest: true };
const model = { settings } as AppModel;
let items: LeaveVault[];
let root: Element;
const inspect = mock(async () => items);
const onLeave = mock(async (cleanup: () => Promise<void>) => cleanup());
const onDone = mock(() => {});
mock.module('../leave-vaults', () => ({ inspectLeaveVaults: inspect }));
mock.module('app/i18n', () => ({ t: (text: string, value: string) => text.replace('{}', value) }));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
const { LeaveNetwork } = await import('../leave-network');

function copy(name: string, state: Partial<LeaveVault> = {}): LeaveVault {
    return {
        id: name, name, open: false, blocked: false, unsynced: false, conflicts: false, unknown: false,
        incoming: [], backup: mock(async () => {}), remove: mock(async () => {}), ...state
    };
}
function button(text: string) {
    const target = Array.from(root.getElementsByTagName('button')).find(el => el.textContent === text);
    if (!target) throw Error('Missing button ' + text);
    return target;
}
const settle = () => act(async () => { await Promise.resolve(); });
async function click(text: string) {
    await act(() => button(text).click());
    await settle();
}
async function show(owner = false, leaving = false) {
    await act(() => render(h(LeaveNetwork, { model, owner, leaving, onLeave, onDone }), root));
    await settle();
}
const inputs = () => root.getElementsByTagName('input');
async function confirm(checked: boolean) {
    const input = inputs()[0];
    expect(input.hasAttribute('disabled')).toBe(false);
    input.checked = checked;
    await act(() => { input.dispatchEvent(new Event('change')); });
}
beforeEach(() => {
    root = container();
    settings.canRemoveLatest = true;
    items = [copy('Travel')];
    inspect.mockClear();
    onLeave.mockClear();
    onDone.mockClear();
});
afterEach(() => act(() => render(null, root)));

test('blocked copies replace the checkbox with named steps, while downloads and rechecking remain available', async () => {
    items = [copy('Work', { open: true }), copy('Home', { conflicts: true, blocked: true }), copy('Travel')];
    await show();
    await click('Leave network');
    expect(inputs()).toHaveLength(0);
    const submit = button('Confirm and leave');
    expect(submit.hasAttribute('disabled')).toBe(true);
    const reason = Array.from(root.getElementsByTagName('div')).find(el => el.getAttribute('id') === submit.getAttribute('aria-describedby'));
    expect(reason?.textContent).toContain('Work · This vault is open.');
    expect(reason?.textContent).toContain('Close database');
    expect(reason?.textContent).toContain('Home · Resolve the conflicts');
    expect(reason?.textContent).not.toContain('Travel');
    await click('Confirm and leave');
    expect(onLeave).not.toHaveBeenCalled();
    await click('Download backup');
    expect(items[0].backup).toHaveBeenCalledTimes(1);
    items = [copy('Work'), copy('Home'), copy('Travel')];
    await click('Try again');
    expect(inputs()).toHaveLength(1);
    expect(inputs()[0].checked).toBe(false);
    expect(button('Confirm and leave').hasAttribute('disabled')).toBe(true);
});

test('inspection failures, blocked edits and disabled removal are distinct from advisory sync warnings', async () => {
    items = [copy('Work', { blocked: true, unknown: true }), copy('Home', { blocked: true, unsynced: true })];
    await show();
    await click('Leave network');
    expect(inputs()).toHaveLength(0);
    expect(root.textContent).toContain('Work · Could not verify this copy');
    expect(root.textContent).toContain('Home · Check for unsaved changes');
    settings.canRemoveLatest = false;
    await click('Try again');
    expect(root.textContent).toContain('Removal from recent vaults is disabled.');
    expect(inputs()).toHaveLength(0);
    settings.canRemoveLatest = true;
    items = [copy('Work', { unknown: true }), copy('Home', { unsynced: true })];
    await click('Try again');
    expect(root.textContent).toContain('Sync status unknown');
    expect(root.textContent).toContain('Unsynced changes');
    await confirm(true);
    expect(button('Confirm and leave').hasAttribute('disabled')).toBe(false);
});

test('the label targets the checkbox, routine rerenders preserve selection and a different action requires new consent', async () => {
    await show();
    await click('Leave network');
    const label = root.getElementsByTagName('label')[0];
    const input = inputs()[0];
    expect(input.getAttribute('id')).toBeTruthy();
    expect(label.getAttribute('for')).toBe(input.getAttribute('id'));
    expect(input.parentNode).toBe(label);
    expect(label.textContent).toContain('Remove the listed vaults');
    await confirm(true);
    await show();
    expect(inputs()[0]).toBe(input);
    expect(input.checked).toBe(true);
    expect(inspect).toHaveBeenCalledTimes(1);
    await confirm(false);
    expect(button('Confirm and leave').hasAttribute('disabled')).toBe(true);
    await confirm(true);
    await show(true);
    expect(inputs()[0].checked).toBe(false);
    expect(button('Confirm and dissolve').hasAttribute('disabled')).toBe(true);
    await click('Cancel');
    expect(onLeave).not.toHaveBeenCalled();
});

test('a backup shows busy status and a failed download resets consent', async () => {
    let fail!: () => void;
    items[0].backup = () => new Promise((_, reject) => { fail = reject; });
    await show();
    await click('Leave network');
    await confirm(true);
    await click('Download backup');
    expect(inputs()[0].hasAttribute('disabled')).toBe(true);
    expect(root.textContent).toContain('Preparing backup…');
    expect(button('Confirm and leave').hasAttribute('disabled')).toBe(true);
    await act(async () => { fail(); });
    expect(inputs()[0].checked).toBe(false);
    expect(inputs()[0].hasAttribute('disabled')).toBe(false);
    expect(root.textContent).toContain('Could not download Travel');
});

test('a changed selection invalidates consent before removal, including when finishing an interrupted leave', async () => {
    await show(false, true);
    expect(root.textContent).not.toContain('Cancel');
    await confirm(true);
    const reviewed = items[0];
    items = [reviewed, copy('New')];
    await click('Finish leaving');
    expect(onLeave).not.toHaveBeenCalled();
    expect(reviewed.remove).not.toHaveBeenCalled();
    expect(inputs()[0].checked).toBe(false);
    expect(button('Finish leaving').hasAttribute('disabled')).toBe(true);
    await confirm(true);
    await click('Finish leaving');
    expect(onDone).toHaveBeenCalledTimes(1);
    for (const item of items) expect(item.remove).toHaveBeenCalledTimes(1);
});
