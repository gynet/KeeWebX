import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { nonce } from '@keewebx/crypto';
import type { AppModel } from 'models/app-model';
import type { DevicePairingEvents } from '../device-pairing';
import { maxRequestsPerMember, type JoinEntry } from '../join-request';
import type { Device } from '../store';
import { container } from './mesh-dom';

const inviter: Device = { key: 'inviter', name: 'Work Mac', proposedName: 'Laptop', secret: 'private' };
const controls = {
    decide: mock(async (_entry: JoinEntry, _approve: boolean) => {}),
    cancel: mock(async (_entry: JoinEntry) => {}),
    reload: mock(async () => {})
};
const accept = mock(() => {});
const stop = mock(() => {});
const added = mock((_device: Device) => {});
const create = mock(async () => {});
let events: DevicePairingEvents;
const setup = mock(async (_text: string | undefined, callbacks: DevicePairingEvents) => {
    events = callbacks;
    return { accept, stop };
});
const sync = { config: {}, startDeviceSetup: setup };
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => ({ subscribeInvalidation: () => () => {} }) }));
mock.module('../vault-status', () => ({ deviceName: (device: Device) => device.name || 'Unknown device' }));
mock.module('ui-kit/mark', () => ({ Icon: () => null }));
mock.module('app/i18n', () => ({
    t: (text: string, value: string) => text.replace('{}', value),
    currentLocale: () => 'en'
}));
const { JoinRequests, joinRequestView } = await import('../join-requests');
const { DeviceSetup } = await import('../device-setup');

let root: Element;
const originals = ['window', 'document', 'matchMedia'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
beforeEach(() => {
    root = container();
    for (const action of [...Object.values(controls), setup, added, create, accept, stop]) action.mockClear();
    Object.assign(globalThis, {
        window: new EventTarget(), document: new EventTarget(), matchMedia: () => ({ matches: false })
    });
});
afterEach(async () => {
    await act(() => render(null, root));
    for (const [key, original] of originals) {
        if (original) Object.defineProperty(globalThis, key, original);
        else Reflect.deleteProperty(globalThis, key);
    }
});

function entry(role: JoinEntry['role'], status: JoinEntry['status'] = 'pending'): JoinEntry {
    return { role, status, request: {
        applicantName: 'Tablet', applicantKey: 'applicant', inviterKey: inviter.key, ownerKey: 'owner',
        networkId: 'network', secret: 'request-secret', expiresAt: Date.now() + 60_000
    } };
}
async function show(entries: JoinEntry[], ready = true, failed = false) {
    const requests = { ...controls, entries, ready, failed };
    const view = joinRequestView(requests);
    await act(() => render(h(JoinRequests, { view, list: [inviter] }), root));
    return view.canStart;
}
function buttons() {
    return Array.from(root.getElementsByTagName('button'), button => button.textContent);
}
async function click(label: string) {
    const button = Array.from(root.getElementsByTagName('button')).find(button => button.textContent?.startsWith(label));
    if (!button) throw Error('Missing action ' + label);
    await act(() => button.click());
}

test('loading and retrying the request list never offer new setup or stale decisions', async () => {
    const stale = entry('owner');
    expect(await show([stale], false)).toBe(false);
    expect(root.textContent).toBe('');
    expect(buttons()).toEqual([]);
    expect(await show([stale], true, true)).toBe(false);
    expect(root.textContent).not.toContain('Tablet');
    expect(buttons()).toEqual(['Try again']);
    await click('Try again');
    expect(controls.reload).toHaveBeenCalledTimes(1);
    expect(await show([])).toBe(true);
    expect(root.textContent).toBe('');
});

test('an owner sees the applicant and local inviter alias, and approval still waits for a connection', async () => {
    const request = entry('owner');
    expect(await show([request])).toBe(true);
    expect(root.textContent).toContain('Tablet');
    expect(root.textContent).toContain('Invited by Work Mac');
    expect(root.textContent).not.toContain('Laptop');
    expect(root.textContent).not.toContain(request.request.secret);
    expect(buttons()).toEqual(['Approve', 'Decline']);
    const time = root.getElementsByTagName('time')[0];
    expect(time.getAttribute('dateTime')).toBe(new Date(request.request.expiresAt).toISOString());
    await click('Approve');
    expect(controls.decide).toHaveBeenCalledWith(request, true);
    expect(root.textContent).not.toContain('Added');
    await show([{ ...request, status: 'approved' }]);
    expect(root.textContent).toContain('Approved. Waiting for the new device to connect.');
    expect(buttons()).toEqual([]);
    await show([{ ...request, status: 'admitted' }]);
    expect(root.textContent).toBe('');
});

test('a failed owner decision can be retried and declined requests leave the owner queue', async () => {
    const request = entry('owner');
    controls.decide.mockRejectedValueOnce(Error('Storage error'));
    await show([request]);
    await click('Decline');
    expect(root.textContent).toContain('Could not update this request. Try again.');
    await click('Decline');
    expect(controls.decide).toHaveBeenCalledTimes(2);
    expect(controls.decide).toHaveBeenLastCalledWith(request, false);
    expect(root.textContent).not.toContain('Try again');
    await show([{ ...request, status: 'declined' }]);
    expect(root.textContent).toBe('');
});

test('a double tap cannot send conflicting decisions or resolve a request after its deadline', async () => {
    const request = entry('owner');
    await show([request]);
    const [approve, decline] = Array.from(root.getElementsByTagName('button'));
    let save!: () => void;
    controls.decide.mockImplementationOnce(() => new Promise<void>(resolve => { save = resolve; }));
    await act(() => { approve.click(); decline.click(); });
    expect(controls.decide).toHaveBeenCalledTimes(1);
    expect(controls.decide).toHaveBeenCalledWith(request, true);
    expect(approve.hasAttribute('disabled')).toBe(true);
    expect(decline.hasAttribute('disabled')).toBe(true);
    await act(async () => { save(); await Promise.resolve(); });
    request.request.expiresAt = Date.now() - 1;
    await click('Decline');
    expect(controls.decide).toHaveBeenCalledTimes(1);
});

test('an inviter can cancel before delivery, then sees the owner decision without owner controls', async () => {
    const request = entry('inviter');
    await show([request]);
    expect(root.textContent).toContain('Waiting to send the request to the network owner.');
    expect(buttons()).toEqual(['Cancel request']);
    await click('Cancel request');
    expect(controls.cancel).toHaveBeenCalledWith(request);
    await show([{ ...request, status: 'delivered' }]);
    expect(root.textContent).toContain('Waiting for the network owner to approve.');
    expect(buttons()).toEqual([]);
    await show([{ ...request, status: 'approved' }]);
    expect(buttons()).toEqual([]);
    const declined = { ...request, status: 'declined' as const };
    await show([declined]);
    expect(buttons()).toEqual(['Dismiss']);
    await click('Dismiss');
    expect(controls.cancel).toHaveBeenLastCalledWith(declined);
    expect(controls.decide).not.toHaveBeenCalled();
});

test('the member request limit blocks only new member invitations and ignores expired rows', async () => {
    const queue = Array.from({ length: maxRequestsPerMember }, (_, i) => {
        const item = entry('inviter');
        item.request.applicantKey += i;
        return item;
    });
    expect(await show(queue)).toBe(false);
    expect(root.textContent).toContain('before inviting another device.');
    expect(await show(queue.map(item => ({ ...item, role: 'owner' })))).toBe(true);
    queue[0].request.expiresAt = Date.now() - 1;
    expect(await show(queue)).toBe(true);
    expect(root.getElementsByTagName('article')).toHaveLength(maxRequestsPerMember - 1);
});

test('an applicant cannot start another setup before canceling, dismissing a refusal or expiring', async () => {
    const request = entry('applicant');
    expect(await show([request])).toBe(false);
    expect(root.textContent).toContain('Request to join Mesh');
    expect(root.textContent).toContain('Waiting for the network owner to approve.');
    expect(buttons()).toEqual(['Cancel request']);
    await click('Cancel request');
    expect(controls.cancel).toHaveBeenCalledWith(request);
    expect(await show([])).toBe(true);
    expect(await show([{ ...request, status: 'approved' }])).toBe(false);
    expect(root.textContent).toContain('Waiting to connect');
    expect(await show([{ ...request, status: 'declined' }])).toBe(false);
    expect(root.textContent).toContain('The network owner declined this request.');
    expect(buttons()).toEqual(['Dismiss']);
    request.request.expiresAt = Date.now() - 1;
    expect(await show([request])).toBe(true);
    expect(root.textContent).toBe('');
});

function showSetup(role: 'owner' | 'member' | 'detached') {
    return act(() => render(h(DeviceSetup, {
        role, model: {} as AppModel, onStart() {}, onAdded: added, onCreate: create
    }), root));
}
function memberCode() {
    const expiry = Date.now() + 60_000;
    const invite = JSON.stringify(['kwx2', expiry, nonce(), nonce()]);
    return JSON.stringify(['kwxm1', nonce(), '04' + 'a'.repeat(128), expiry, invite]);
}

test('members can only invite another browser and confirming the code cannot add a device', async () => {
    await showSetup('member');
    expect(buttons()).toHaveLength(1);
    expect(root.textContent).toContain('The network owner must approve new devices.');
    expect(root.getElementsByTagName('input')).toHaveLength(0);
    await click('Invite device');
    expect(setup.mock.calls[0][0]).toBeUndefined();
    await act(() => events.invite(memberCode()));
    expect(root.getElementsByTagName('img')).toHaveLength(1);
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('12345 67890');
    expect(root.textContent).toContain('within 24 hours');
    await click('Codes match. Connect');
    expect(accept).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain('Submitting request…');
    await act(() => events.requested?.());
    expect(stop).toHaveBeenCalledTimes(1);
    await act(() => events.paired(inviter));
    expect(added).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
});

test('a detached browser accepts a member invitation file without reporting membership', async () => {
    await showSetup('detached');
    expect(root.textContent).toContain('Create network');
    expect(root.textContent).toContain('Join existing network');
    const code = memberCode();
    const picker = root.getElementsByTagName('input')[1];
    Object.assign(picker, { files: [new File([code], 'invite.kwx-pair')] });
    await act(async () => { picker.dispatchEvent(new Event('change')); await Promise.resolve(); });
    expect(setup.mock.calls[0][0]).toBe(code);
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('within 24 hours');
    await act(() => events.requested?.());
    expect(added).not.toHaveBeenCalled();
});

test('the owner keeps Headless setup and direct invitations still report a completed link', async () => {
    await showSetup('owner');
    expect(root.textContent).toContain('Add Headless');
    expect(root.textContent).not.toContain('Join existing network');
    await click('Invite device');
    await act(() => events.paired(inviter));
    expect(added).toHaveBeenCalledWith(inviter);
    expect(stop).toHaveBeenCalledTimes(1);
});
