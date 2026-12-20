import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { XmlUtils } from 'kdbxweb';
import type { AppModel } from 'models/app-model';
import type { LeaveVault } from '../leave-vaults';

const model = { files: new Map() } as unknown as AppModel;
let items: LeaveVault[];
let root: Element;
const confirmRemoval = mock((_message: string) => false);
const inspect = mock(async (_model: AppModel, ids: ReadonlySet<string>) => items.filter(item => ids.has(item.id)));
mock.module('../leave-vaults', () => ({ inspectWithdrawnVaults: inspect, inspectLeaveVaults: async () => [] }));
mock.module('app/i18n', () => ({ t: (text: string, value: string) => text.replace('{}', value) }));
const { WithdrawnVaults } = await import('../withdrawn-vaults');
const { LeaveNetwork } = await import('../leave-network');

// Use the local XML DOM for node insertion and text, adding just the click
// events needed to exercise Preact's real rendering and effect lifecycle.
function container() {
    const doc = XmlUtils.parse('<root/>');
    const create = doc.createElementNS.bind(doc);
    const text = doc.createTextNode.bind(doc);
    doc.createTextNode = value => {
        const node = text(value);
        node.remove = () => { node.parentNode?.removeChild(node); };
        return node;
    };
    doc.createElementNS = (namespace, tag) => {
        const node = create(namespace, tag);
        const events = new Map<string, EventListener>();
        return Object.assign(node, {
            remove() { node.parentNode?.removeChild(node); },
            addEventListener: (key: string, handler: EventListener) => events.set(key, handler),
            removeEventListener: (key: string) => events.delete(key),
            click() { events.get('click')?.call(node, new Event('click')); }
        });
    };
    return doc.documentElement;
}

function vault(id: string): LeaveVault {
    return {
        id, name: id, owner: 'Phone', open: false, blocked: false, unsynced: false, conflicts: false, unknown: false,
        backup: mock(async () => {}), incoming: [],
        remove: mock(async () => { items = items.filter(item => item.id !== id); })
    };
}

const show = (ids = ['Work', 'Travel']) => act(async () => {
    render(h(WithdrawnVaults, { model, ids: new Set(ids) }), root);
    await Promise.resolve();
});
function button(label: string, scope = root) {
    const node = Array.from(scope.getElementsByTagName('button')).find(el => el.textContent === label);
    if (!node) throw Error('Missing button ' + label);
    return node as HTMLButtonElement;
}
async function click(label: string, scope = root) {
    await act(() => button(label, scope).click());
    await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
    root = container();
    items = [vault('Work'), vault('Travel')];
    inspect.mockClear();
    confirmRemoval.mockClear();
    confirmRemoval.mockReturnValue(false);
    Object.assign(globalThis, { confirm: confirmRemoval });
});

afterEach(async () => {
    await act(() => render(null, root));
    Reflect.deleteProperty(globalThis, 'confirm');
});

test('one explicit confirmation removes only the named local copy, independently of downloads', async () => {
    const [work, travel] = items;
    const incoming = mock(async () => {});
    Object.assign(work, { owner: undefined, conflicts: true, unsynced: true, incoming: [incoming] });
    await show();
    expect(root.textContent).toContain('Pending cleanup');
    expect(root.textContent).toContain('Sharing stopped');
    expect(root.textContent).toContain('This local copy no longer receives updates.');
    expect(root.textContent).toContain('Original owner · Unknown owner');
    expect(root.textContent).toContain('Original owner · Phone');
    expect(root.textContent).toContain('Unresolved conflicts · Unsynced changes');
    const row = root.getElementsByTagName('article')[0];
    await click('Download backup', row);
    await click('Download incoming copy 1', row);
    expect(work.backup).toHaveBeenCalledTimes(1);
    expect(incoming).toHaveBeenCalledTimes(1);
    expect(confirmRemoval).not.toHaveBeenCalled();
    await click('Delete local copy', row);
    expect(confirmRemoval.mock.calls[0][0]).toContain('Work');
    expect(work.remove).not.toHaveBeenCalled();
    confirmRemoval.mockReturnValue(true);
    await click('Delete local copy', row);
    expect(work.remove).toHaveBeenCalledTimes(1);
    expect(travel.remove).not.toHaveBeenCalled();
    expect(root.textContent).not.toContain('Work');
    expect(root.textContent).toContain('Travel');
});

test('open and incomplete copies remain visible for backup but cannot be deleted', async () => {
    Object.assign(items[0], { open: true, blocked: true });
    Object.assign(items[1], { conflicts: true, incomplete: true, blocked: true });
    await show();
    expect(root.textContent).toContain('Save and close this vault first.');
    expect(root.textContent).toContain('This incoming copy is incomplete.');
    for (const row of Array.from(root.getElementsByTagName('article'))) {
        expect(button('Delete local copy', row).hasAttribute('disabled')).toBe(true);
        await click('Delete local copy', row);
        await click('Download backup', row);
    }
    expect(confirmRemoval).not.toHaveBeenCalled();
    for (const item of items) expect(item.backup).toHaveBeenCalledTimes(1);
});

test('a pending recent-list update offers a retry without asking to delete the same file again', async () => {
    const [item] = items;
    item.pending = true;
    await show(['Work']);
    expect(root.textContent).toContain('Only the recent vaults list needs updating.');
    expect(root.textContent).not.toContain('Delete local copy');
    expect(root.textContent).not.toContain('Download backup');
    await click('Try again');
    expect(confirmRemoval).not.toHaveBeenCalled();
    expect(item.remove).toHaveBeenCalledTimes(1);
});

test('a stale cleanup never retries automatically and requires reviewing the new copy', async () => {
    const remove = mock(async () => { throw Error('changed'); });
    items[0].remove = remove;
    confirmRemoval.mockReturnValue(true);
    await show(['Work']);
    await show(['Work']);
    expect(inspect).toHaveBeenCalledTimes(1);
    await click('Delete local copy');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(root.textContent).toContain('Review the latest copy and try again.');
    await show([]);
    expect(root.textContent).toBe('');
});

test('only the owner sees the network dissolution action and its effect on members', async () => {
    const props = { model, leaving: false, onLeave: mock(async () => {}), onDone() {} };
    await act(() => render(h(LeaveNetwork, { ...props, owner: true }), root));
    await click('Dissolve network');
    expect(root.textContent).toContain('All devices will leave this network when they reconnect.');
    expect(root.textContent).toContain('Confirm and dissolve');
    await click('Cancel');
    await act(() => render(null, root));
    await act(() => render(h(LeaveNetwork, props), root));
    await click('Leave network');
    expect(root.textContent).not.toContain('Dissolve');
    expect(root.textContent).toContain('Confirm and leave');
    expect(props.onLeave).not.toHaveBeenCalled();
});
