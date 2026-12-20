import { afterEach, expect, mock, test } from 'bun:test';
import { h, render, type ComponentChildren } from 'preact';
import { act } from 'preact/test-utils';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import type { VaultConflict } from 'app/vault-conflicts';
import { container } from './mesh-dom';

// Use the real review component and substitute only the native dialog shell.
mock.module('app/prompt-dialog', () => ({
    PromptDialog({ children, confirm, disabled, confirmLabel }: {
        children: ComponentChildren; confirm?: () => void; disabled: boolean; confirmLabel: string;
    }) {
        return h('section', {}, children, confirm && h('button', { disabled, onClick: confirm }, confirmLabel));
    }
}));
mock.module('app/i18n', () => ({ t: (text: string, arg: string) => text.replace('{}', arg) }));
mock.module('app/vault-location', () => ({ vaultDisplayName: () => 'Work' }));
mock.module('ui-kit/conflict-choices', () => ({ ConflictChoices: () => null }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => ({ subscribeInvalidation: () => () => {} }) }));
const { VaultConflicts } = await import('app/vault-conflicts');
const root = container();
const confirm = mock(() => true);
Object.assign(globalThis, { window: { confirm } });

function button(label: string) {
    return Array.from(root.getElementsByTagName('button')).find(node => node.textContent === label);
}
async function click(label: string) {
    const action = button(label);
    expect(action).toBeDefined();
    expect(action!.disabled).toBeFalsy();
    await act(() => action!.click());
}
async function show(load: VaultConflict['load']) {
    const file = { db: {}, editSeq: 1 } as FileModel;
    const model = {} as AppModel;
    const issue = {
        id: 'review', file, device: 'Tablet', ready: () => true, load,
        resolve: mock(async () => {}), pause: mock(async () => {}), backup: mock(() => {})
    };
    await act(() => render(h(VaultConflicts, { model, issues: [issue] }), root));
    await click('Review changes');
    await act(async () => {});
    return issue;
}
afterEach(() => {
    confirm.mockClear();
    return act(() => render(null, root));
});

test('manual review allows downloading first and requires explicit confirmation to keep local', async () => {
    const keepLocal = mock(async () => {});
    const issue = await show(async () => ({ reason: 'manual', keepLocal }));
    await click('Download encrypted copy from Tablet');
    expect(issue.backup).toHaveBeenCalledTimes(1);
    confirm.mockReturnValueOnce(false);
    await click('Keep this device’s version');
    expect(keepLocal).not.toHaveBeenCalled();
    await click('Keep this device’s version');
    expect(keepLocal).toHaveBeenCalledTimes(1);
    expect(issue.pause).not.toHaveBeenCalled();
});
test('an incorporated edit can finish without a destructive warning', async () => {
    const keepLocal = mock(async () => {});
    await show(async () => ({ reason: 'current', keepLocal }));
    await click('Finish review');
    expect(keepLocal).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
});
test('a verified zero-conflict merge still offers save and sync', async () => {
    const issue = await show(async () => ({ head: 'current', conflicts: [] }));
    await click('Save and sync');
    expect(issue.resolve).toHaveBeenCalledWith('current', []);
});
test('an unreadable review has no action that can clear the pending edit', async () => {
    await show(async () => { throw Error('stale review'); });
    expect(root.textContent).toContain('Both encrypted copies are preserved');
    for (const label of ['Save and sync', 'Keep this device’s version', 'Finish review']) {
        expect(button(label)).toBeUndefined();
    }
});
