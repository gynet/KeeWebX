import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { h, render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { nonce } from '@keewebx/crypto';
import type { PairReview } from '@keewebx/p2p/pairing';
import { createTurnGrant, type Network } from '@keewebx/p2p/transport';
import { deadlineClock } from '../../../scripts/tests/deadline-clock';
import type { AppModel } from 'models/app-model';
import type { BrowserPairAction } from 'app/extension-host/sync-contribution';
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
const settings = mock(() => {});
const reveal = mock((_options?: ScrollIntoViewOptions) => {});
let events: DevicePairingEvents;
const setup = mock(async (_text: string | undefined, callbacks: DevicePairingEvents) => {
    events = callbacks;
    return { accept, stop };
});
const sync = { config: { network: { relays: [], stun: [] } as Network }, startDeviceSetup: setup };
mock.module('../runtime', () => ({ runtime: () => sync }));
mock.module('comp/app/session-access', () => ({ getSessionAccess: () => ({ subscribeInvalidation: () => () => {} }) }));
mock.module('../member-presence', () => ({ deviceName: (device: Device) => device.name || 'Unknown device' }));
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
    reveal.mockClear();
    root = container(reveal);
    sync.config.network = { relays: [], stun: [] };
    for (const action of [...Object.values(controls), setup, added, create, accept, stop, settings]) action.mockClear();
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
function buttonLabel(button: HTMLButtonElement) {
    return button.getAttribute('aria-label') || button.textContent;
}
function buttons() {
    return Array.from(root.getElementsByTagName('button'), buttonLabel);
}
function action(label: string) {
    const button = Array.from(root.getElementsByTagName('button')).find(button => buttonLabel(button) === label);
    if (!button) throw Error('Missing action ' + label);
    return button;
}
async function click(label: string) {
    await act(() => action(label).click());
}
// XML fixture only. The normal click helper stays untrusted.
async function trustedClick(label: string) {
    await act(() => { action(label).dispatchEvent({ type: 'click', isTrusted: true } as Event); });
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
    expect(root.textContent).toContain('Mesh member · Can sync shared vaults');
    expect(root.textContent).toContain('No vaults are shared by this approval.');
    expect(root.textContent).not.toContain('Laptop');
    expect(root.textContent).not.toContain(request.request.secret);
    expect(buttons()).toEqual(['Approve', 'Decline']);
    const time = root.getElementsByTagName('time')[0];
    expect(time.getAttribute('dateTime')).toBe(new Date(request.request.expiresAt).toISOString());
    await click('Approve');
    expect(controls.decide).toHaveBeenCalledWith(request, true);
    expect(root.textContent).not.toContain('Added');
    await show([{ ...request, status: 'approved' }]);
    expect(root.textContent).toContain('Approved. Keep KeeWebX open on the new device and the owner’s device');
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
    expect(root.textContent).toContain('To send the request, keep KeeWebX open here and on the owner’s device.');
    expect(buttons()).toEqual(['Cancel request']);
    await click('Cancel request');
    expect(controls.cancel).toHaveBeenCalledWith(request);
    await show([{ ...request, status: 'delivered' }]);
    expect(root.textContent).toContain('Open Mesh → Devices on the network owner’s device');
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

test('only the inviter sees the local owner alias while awaiting approval', async () => {
    const list = [inviter, { ...inviter, key: 'owner', name: 'Home iPad' }];
    async function display(item: JoinEntry) {
        const view = joinRequestView({ ...controls, entries: [item], ready: true, failed: false });
        await act(() => render(h(JoinRequests, { view, list }), root));
    }
    await display(entry('inviter'));
    expect(root.textContent).toContain('keep KeeWebX open here and on the owner’s device (Home iPad)');
    await display(entry('inviter', 'delivered'));
    expect(root.textContent).toContain('Open Mesh → Devices on Home iPad');
    expect(root.textContent).not.toContain('Work Mac');
    await display(entry('applicant'));
    expect(root.textContent).not.toContain('Home iPad');
    await display(entry('inviter', 'approved'));
    expect(root.textContent).toContain('until they connect');
    expect(root.textContent).not.toContain('Open Mesh');
});

test('an applicant cannot start another setup before canceling, dismissing a refusal or expiring', async () => {
    const request = entry('applicant');
    expect(await show([request])).toBe(false);
    expect(root.textContent).toContain('Request to join Mesh');
    expect(root.textContent).toContain('Open Mesh → Devices on the network owner’s device');
    expect(buttons()).toEqual(['Cancel request']);
    await click('Cancel request');
    expect(controls.cancel).toHaveBeenCalledWith(request);
    expect(await show([])).toBe(true);
    expect(await show([{ ...request, status: 'approved' }])).toBe(false);
    expect(root.textContent).toContain('until they connect');
    expect(await show([{ ...request, status: 'declined' }])).toBe(false);
    expect(root.textContent).toContain('The network owner declined this request.');
    expect(buttons()).toEqual(['Dismiss']);
    request.request.expiresAt = Date.now() - 1;
    expect(await show([request])).toBe(true);
    expect(root.textContent).toBe('');
});

type SetupRole = 'owner' | 'member' | 'detached';
const model = {} as AppModel;
function Setup({ role, initialJoin, browser }: { role: SetupRole; initialJoin: boolean; browser?: BrowserPairAction }) {
    const [joining, setJoining] = useState(initialJoin);
    return h(DeviceSetup, {
        role, joining, setJoining, browser, model, onStart() {}, onAdded: added, onCreate: create, onSettings: settings
    });
}
function showSetup(role: SetupRole, initialJoin = false, browser?: BrowserPairAction) {
    return act(() => render(h(Setup, { role, initialJoin, browser, key: String(initialJoin) }), root));
}
const switchToConnect = 'Show Connect QR instead';
const browserCode = 'test-connect-request';
const origin = 'https://login.example.test';
function temporaryCode() {
    return JSON.stringify(['kwx4', Date.now() + 60_000, nonce(), nonce()]);
}
function review(role: 'owner' | 'member' | 'headless' | 'connect' | 'applicant'): PairReview {
    const directory = { networkId: nonce(), ownerKey: '04' + 'a'.repeat(128) };
    const owner = { role: 'owner', name: 'Home phone', ...directory } as const;
    const applicant = { role: 'applicant', name: 'New laptop' } as const;
    const common = { ...directory, expiry: Date.now() + 60_000, key: '04' + 'b'.repeat(128) };
    switch (role) {
        case 'owner': return { ...common, kind: 'membership', local: applicant, remote: owner, key: owner.ownerKey };
        case 'member': return { ...common, kind: 'request', local: applicant, remote: { ...directory, role, name: 'Member tablet' } };
        case 'applicant': return { ...common, kind: 'membership', local: owner, remote: applicant };
        case 'headless': return { ...common, kind: 'backup', local: owner, remote: { role, name: 'Family backup' } };
        case 'connect': return { ...common, kind: 'connect', local: owner, remote: { role, origin }, origin };
    }
}
function browserAction(disabled = false) {
    return {
        disabled, origin,
        accepts: mock((text: string) => text === browserCode),
        start: mock((_event: Event, _request: string) => true),
        verify: mock(async () => {}),
        register: mock(async () => () => {})
    };
}
async function openAdd(role: 'owner' | 'member', browser?: BrowserPairAction) {
    await showSetup(role, false, browser);
    await click('Add device');
}
async function useCode(code: string) {
    root.getElementsByTagName('textarea')[0].value = code;
    await click('Use invitation');
}

async function chooseFile(code: string) {
    const picker = root.getElementsByTagName('input')[1];
    Object.assign(picker, { files: [new File([code], 'invite.kwx-pair')] });
    await act(async () => { picker.dispatchEvent(new Event('change')); await Promise.resolve(); });
}

function ownerCode() {
    return JSON.stringify(['kwx3', Date.now() + 60_000, nonce(), nonce(), 'browser', nonce()]);
}
function memberCode() {
    const expiry = Date.now() + 60_000;
    const invite = JSON.stringify(['kwx2', expiry, nonce(), nonce()]);
    return JSON.stringify(['kwxm1', nonce(), '04' + 'a'.repeat(128), expiry, invite]);
}

test('creating and joining a network are separate choices and require an explicit action', async () => {
    await showSetup('detached');
    expect(buttons()).toEqual(['Create network', 'Join existing network']);
    expect(root.getElementsByTagName('input')).toHaveLength(0);
    expect(root.getElementsByTagName('textarea')).toHaveLength(0);
    await click('Join existing network');
    expect(buttons()).toContain('Show QR code');
    expect(buttons()).toContain('Open invitation');
    expect(buttons()).not.toContain('Create network');
    expect(buttons()).not.toContain('Add device');
    expect(create).not.toHaveBeenCalled();
    await click('Cancel');
    expect(root.getElementsByTagName('input')).toHaveLength(0);
    await click('Create network');
    expect(create).toHaveBeenCalledTimes(1);
    expect(setup).not.toHaveBeenCalled();
});

test('a newly joined member can finish the pending receipt after its role changes', async () => {
    await showSetup('detached');
    await click('Join existing network');
    await click('Show QR code');
    await act(() => events.compare('1234567890', review('owner')));
    await trustedClick('Codes match. Connect');
    expect(accept).toHaveBeenCalledTimes(1);
    await showSetup('member');
    expect(events.current()).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    await act(() => events.paired(inviter));
    expect(added).toHaveBeenCalledWith(inviter);
    expect(buttons()).toEqual(['Add device']);
});

test('Add device offers both directions without asking what will be scanned', async () => {
    await showSetup('owner');
    expect(buttons()).toEqual(['Add device']);
    await click('Add device');
    expect(buttons()).toContain('Open invitation');
    expect(buttons()).toContain('Show QR code');
    expect(buttons()).toContain('Choose QR photo or file');
    expect(buttons()).not.toContain('Phone, tablet or computer');
    expect(buttons()).not.toContain('Headless backup node');
    expect(buttons()).not.toContain('Connect browser');
    expect(root.getElementsByTagName('textarea')).toHaveLength(1);
    await click('Back');
    expect(buttons()).toEqual(['Add device']);
    expect(setup).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
});

test('the same owner QR identifies Connect at comparison and requires a focused trusted approval', async () => {
    const browser = browserAction();
    await openAdd('owner', browser);
    await click('Show QR code');
    expect(setup).toHaveBeenCalledTimes(1);
    expect(setup.mock.calls[0][0]).toBeUndefined();
    expect(events.temporary).toBe(true);
    expect(events.browser).toBe(browser);
    await act(() => events.invite(temporaryCode()));
    expect(root.getElementsByTagName('img')).toHaveLength(1);
    expect(buttons()).not.toContain(switchToConnect);
    expect(buttons()).not.toContain('Approve browser');
    const details = review('connect');
    await act(() => events.compare('1234567890', details));
    expect(root.getElementsByTagName('img')).toHaveLength(0);
    expect(root.textContent).toContain('Connect browser');
    expect(root.textContent).toContain(origin);
    expect(root.textContent).toContain(details.key.slice(-10));
    expect(root.textContent).not.toContain(details.key);
    expect(root.textContent).toContain('Autofill requests only. No database, backup or network management access.');
    expect(root.textContent).toContain('12345 67890');
    expect(buttons()).not.toContain('Codes match. Connect');
    Object.assign(document, { hasFocus: () => true });
    await click('Approve browser');
    Object.assign(document, { hasFocus: () => false });
    await trustedClick('Approve browser');
    Object.assign(document, { hasFocus: () => true, hidden: true });
    await trustedClick('Approve browser');
    expect(accept).not.toHaveBeenCalled();
    Object.assign(document, { hidden: false });
    await trustedClick('Approve browser');
    expect(accept).toHaveBeenCalledTimes(1);
    expect(buttons()).not.toContain('Approve browser');
    expect(root.textContent).toContain('Waiting for the other device to confirm');
    await act(() => events.requested?.());
    expect(buttons()).toEqual(['Add device']);
    expect(browser.start).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
});

test('canceling a scanned Connect review drops late callbacks before the next backup review', async () => {
    const browser = browserAction();
    await openAdd('owner', browser);
    const code = temporaryCode();
    await chooseFile(code);
    expect(setup.mock.calls[0][0]).toBe(code);
    expect(events.expectHeadless).toBe(false);
    expect(browser.accepts).not.toHaveBeenCalled();
    const previous = events;
    await act(() => previous.compare('1234567890', review('connect')));
    expect(buttons()).toContain('Approve browser');
    await click('Cancel');
    expect(previous.current()).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
    await useCode(temporaryCode());
    await act(() => {
        previous.invite(temporaryCode());
        previous.compare('1234567890', review('connect'));
        previous.paired(inviter);
        previous.requested?.();
    });
    expect(events.current()).toBe(true);
    expect(root.getElementsByTagName('img')).toHaveLength(0);
    expect(root.textContent).not.toContain('12345');
    await act(() => events.compare('ABCDE67890', review('headless')));
    expect(root.textContent).toContain('Headless backup node');
    expect(root.textContent).toContain('Family backup');
    expect(root.textContent).toContain('Stores encrypted backups');
    expect(root.textContent).not.toContain(origin);
    expect(buttons()).not.toContain('Approve browser');
    expect(buttons()).toContain('Codes match. Connect');
    expect(accept).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
    expect(browser.start).not.toHaveBeenCalled();
    expect(browser.register).not.toHaveBeenCalled();
});

test.each(['click', 'change'])('a browser request goes directly to Connect via the original %s event', async event => {
    const browser = browserAction();
    await openAdd('owner', browser);
    if (event === 'click') await useCode(browserCode);
    else await chooseFile(browserCode);
    expect(browser.accepts).toHaveBeenCalledWith(browserCode);
    expect(browser.start).toHaveBeenCalledTimes(1);
    expect(browser.start.mock.calls[0][0].type).toBe(event);
    expect(browser.start.mock.calls[0][1]).toBe(browserCode);
    expect(setup).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
});

test('the browser limit blocks legacy Connect requests but keeps ordinary pairing available', async () => {
    const browser = browserAction(true);
    await openAdd('owner', browser);
    await useCode(browserCode);
    expect(browser.start).not.toHaveBeenCalled();
    expect(setup).not.toHaveBeenCalled();
    await click('Show QR code');
    expect(events.browser?.disabled).toBe(true);
    await act(() => events.invite(temporaryCode()));
    expect(buttons()).not.toContain(switchToConnect);
    await act(() => events.compare('1234567890', review('applicant')));
    expect(root.textContent).toContain('New laptop');
    expect(buttons()).toContain('Codes match. Connect');
    expect(buttons()).not.toContain('Approve browser');
    expect(events.current()).toBe(true);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(browser.start).not.toHaveBeenCalled();
});

test('losing ownership stops the invitation and a stale Connect action cannot authorize a member', async () => {
    const browser = browserAction();
    await openAdd('owner', browser);
    await click('Show QR code');
    await act(() => events.invite(temporaryCode()));
    const previous = events;
    await act(() => previous.compare('1234567890', review('connect')));
    expect(buttons()).toContain('Approve browser');
    await showSetup('member', false, browser);
    await act(() => previous.compare('1234567890', review('connect')));
    expect(buttons()).toEqual(['Add device']);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(events.current()).toBe(false);
    await click('Add device');
    await useCode(browserCode);
    expect(browser.start).not.toHaveBeenCalled();
    expect(setup).toHaveBeenCalledTimes(1);
    await click('Show QR code');
    expect(setup).toHaveBeenCalledTimes(2);
    expect(events.browser).toBeUndefined();
    await act(() => events.invite(temporaryCode()));
    expect(buttons()).not.toContain(switchToConnect);
    await click('Cancel');
    expect(stop).toHaveBeenCalledTimes(2);
    expect(events.current()).toBe(false);
    expect(buttons()).toContain('Show QR code');
    await click('Back');
    expect(buttons()).toEqual(['Add device']);
    expect(added).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
});

test('a direct-only invite offers help four seconds after negotiation without stopping a slow connection', async () => {
    using clock = deadlineClock();
    await openAdd('owner');
    expect(root.textContent).toContain('Direct only · TURN off');
    await click('Show QR code');
    await act(() => clock.advance(20_000));
    expect(root.textContent).not.toContain('Still trying');
    await act(() => events.negotiating?.());
    await act(() => clock.advance(3_999));
    expect(root.textContent).toContain('Connecting directly');
    await act(() => clock.advance(1));
    expect(root.textContent).toContain('Still trying a direct connection');
    expect(root.textContent).toContain('enable TURN on both devices');
    expect(stop).not.toHaveBeenCalled();
    await act(() => events.verifying?.());
    await act(() => clock.advance(4_000));
    expect(root.textContent).toContain('Preparing the comparison code');
    expect(root.textContent).not.toContain('Still trying');
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('12345 67890');
    expect(root.textContent).not.toContain('TURN');
});

test('checking settings cancels only this invitation and ignores its late progress', async () => {
    using clock = deadlineClock();
    await openAdd('member');
    await click('Show QR code');
    const previous = events;
    await act(() => previous.negotiating?.());
    await click('Cancel and check settings');
    expect(settings).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await click('Show QR code');
    await act(() => {
        previous.retrying?.('relay');
        previous.compare('1234567890');
        clock.advance(4_000);
    });
    expect(root.textContent).not.toContain('Still trying');
    expect(root.textContent).not.toContain('Trying KeeWebX Relay');
    expect(root.textContent).not.toContain('12345');
    expect(events.current()).toBe(true);
});

test('failed hosted fallback prompts both devices to check their relay preferences', async () => {
    sync.config.network.requestRelay = async () => { throw Error('unexpected request'); };
    await openAdd('owner');
    await click('Show QR code');
    await act(() => events.failed('peer'));
    expect(root.textContent).toContain('Check that both devices allow KeeWebX Relay');
    expect(root.textContent).not.toContain('could not connect directly');
});

test('a custom grant takes precedence and the UI never requests a hosted relay', async () => {
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    const turn = createTurnGrant({ kind: 'self-hosted', url: 'turn:turn.example.org:3478?transport=udp',
        username: String(Math.floor(Date.now() / 1000) + 180), credential: btoa('synthetic-test-value') });
    try {
        Object.assign(sync.config.network, { requestRelay, turn });
        await openAdd('owner');
        await click('Show QR code');
        expect(root.textContent).toContain('Custom TURN');
        expect(root.textContent).toContain('same TURN type and URL');
        expect(root.textContent).not.toContain('example.org');
        expect(root.textContent).not.toContain('KeeWebX Relay');
        expect(requestRelay).not.toHaveBeenCalled();
    } finally { turn.revoke(); }
});

test('members can only invite another browser and confirming the code cannot add a device', async () => {
    await openAdd('member');
    expect(buttons().sort()).toEqual(['Back', 'Connection settings', 'Show QR code', 'Open invitation',
        'Choose QR photo or file', 'Use invitation'].sort());
    expect(root.textContent).toContain('The network owner must approve new devices.');
    expect(root.getElementsByTagName('input')).toHaveLength(2);
    await click('Show QR code');
    expect(setup.mock.calls[0][0]).toBeUndefined();
    await act(() => events.invite(memberCode()));
    expect(root.getElementsByTagName('img')).toHaveLength(1);
    expect(reveal).not.toHaveBeenCalled();
    await act(() => events.compare('1234567890'));
    expect(reveal).toHaveBeenCalledWith({ block: 'nearest', behavior: 'instant' });
    expect(root.textContent).toContain('12345 67890');
    expect(root.textContent).toContain('within 24 hours');
    await click('Codes match. Request approval');
    expect(accept).toHaveBeenCalledTimes(1);
    expect(root.textContent).toContain('Submitting request…');
    expect(reveal).toHaveBeenCalledTimes(1);
    await act(() => events.requested?.());
    expect(stop).toHaveBeenCalledTimes(1);
    await act(() => events.paired(inviter));
    expect(added).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
});

function joinCode(version: 'kwxj1' | 'kwxjm1') {
    return JSON.stringify([version, JSON.stringify(['kwx2', Date.now() + 60_000, nonce(), nonce()])]);
}

test.each(['owner', 'member'] as const)('one Join QR adapts to a scanning %s without a role picker', async role => {
    await showSetup('detached', true);
    await click('Show QR code');
    expect(events.temporary).toBe(true);
    expect(events.browser).toBeUndefined();
    await act(() => events.invite(temporaryCode()));
    expect(buttons()).not.toContain('Show to a member instead');
    expect(buttons()).not.toContain('Show to the owner instead');
    await act(() => events.negotiating?.());
    const details = review(role);
    await act(() => events.compare('1234567890', details));
    expect(root.textContent).toContain('confirm on both devices');
    expect(root.textContent).toContain(details.key.slice(-10));
    expect(root.textContent).not.toContain(details.key);
    const requested = role === 'member';
    expect(root.textContent).toContain(requested ? 'Inviting member' : 'Network owner');
    expect(root.textContent).toContain(requested ? 'Member tablet' : 'Home phone');
    expect(root.textContent).toContain(requested ? 'within 24 hours' : 'Can sync shared vaults');
    const label = requested ? 'Codes match. Request approval' : 'Codes match. Connect';
    await click(label);
    expect(accept).not.toHaveBeenCalled();
    await trustedClick(label);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(added).not.toHaveBeenCalled();
    if (requested) {
        await act(() => events.requested?.());
        await act(() => events.paired(inviter));
        expect(added).not.toHaveBeenCalled();
    }
});

test('a member scans only a request QR and cannot report the applicant as added', async () => {
    await openAdd('member');
    const code = joinCode('kwxjm1');
    await useCode(code);
    expect(setup.mock.calls[0][0]).toBe(code);
    expect(events.showJoinCode).toBeUndefined();
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('confirm on both devices');
    expect(root.textContent).toContain('Request to join Mesh');
    expect(root.textContent).toContain('within 24 hours');
    await click('Codes match. Request approval');
    expect(accept).toHaveBeenCalledTimes(1);
    await act(() => events.paired(inviter));
    expect(added).not.toHaveBeenCalled();
});

test('one owner input recognizes Headless, legacy and ordinary codes without changing permissions', async () => {
    const browser = browserAction();
    const headless = JSON.stringify(['kwx3', Date.now() + 60_000, nonce(), nonce(), 'headless', null]);
    const legacy = JSON.stringify(['kwx2', Date.now() + 60_000, nonce(), nonce()]);
    const regularCode = joinCode('kwxj1');
    await openAdd('owner', browser);
    await useCode(headless);
    expect(setup.mock.calls[0][0]).toBe(headless);
    expect(events.expectHeadless).toBe(true);
    expect(buttons()).not.toContain('Show QR code instead');
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('Headless backup node');
    await click('Cancel');
    await useCode(legacy);
    expect(setup.mock.calls[1][0]).toBe(legacy);
    expect(events.expectHeadless).toBe(true);
    await act(() => events.failed('different-network'));
    expect(root.textContent).toContain('Headless QR code');
    expect(root.textContent).not.toContain('Leave your current network');
    await useCode(regularCode);
    expect(setup.mock.calls[2][0]).toBe(regularCode);
    expect(events.expectHeadless).toBe(false);
    expect(buttons()).not.toContain(switchToConnect);
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('Mesh member');
    expect(root.textContent).not.toContain('Headless backup node');
    expect(browser.start).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
});

test('unsupported requests explain the required role without recommending that a user leave Mesh', async () => {
    await openAdd('owner');
    await useCode(temporaryCode());
    await act(() => events.failed('different-network', 'connect'));
    expect(root.textContent).toContain('Connect is not ready');
    expect(root.textContent).not.toContain('Autofill via Mesh is off');
    expect(events.connectDisabled).toBeUndefined();
    for (const [full, hint] of [[false, 'supported Connect site'], [true, 'Browser limit reached']] as const) {
        await showSetup('owner', false, browserAction(full));
        await useCode(temporaryCode());
        await act(() => events.failed('different-network', 'connect'));
        expect(root.textContent).toContain(hint);
        expect(root.textContent).not.toContain('Autofill via Mesh is off');
    }
    await openAdd('member');
    for (const role of ['connect', 'headless'] as const) {
        await useCode(temporaryCode());
        await act(() => events.failed('different-network', role));
        expect(root.textContent).toContain('Only the network owner');
        expect(root.textContent).not.toContain('Leave your current network');
    }
    await showSetup('detached', true);
    await useCode(temporaryCode());
    await act(() => events.failed('different-network', 'applicant'));
    expect(root.textContent).toContain('already in the network');
    expect(accept).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
});

test('a mismatched QR role never starts discovery', async () => {
    await openAdd('member');
    for (const code of [joinCode('kwxj1'), memberCode(), JSON.parse(memberCode())[4]]) {
        await useCode(code);
    }
    await useCode(JSON.stringify(['kwx3', Date.now() + 60_000, nonce(), nonce(), 'headless', null]));
    expect(root.textContent).toContain('Ask the network owner to scan');
    await openAdd('owner');
    await useCode(joinCode('kwxjm1'));
    expect(root.textContent).toContain('Ask a member to scan this older code');
    await showSetup('detached', true);
    await useCode(joinCode('kwxjm1'));
    expect(root.textContent).toContain('Ask a network member to scan');
    expect(setup).not.toHaveBeenCalled();
});

test('a detached browser accepts a member invitation file without reporting membership', async () => {
    const requestRelay = mock(async (): Promise<never> => { throw Error('unexpected request'); });
    sync.config.network.requestRelay = requestRelay;
    await showSetup('detached');
    expect(root.textContent).toContain('Create network');
    expect(root.textContent).toContain('Join existing network');
    await click('Join existing network');
    const code = memberCode();
    await chooseFile(code);
    expect(setup.mock.calls[0][0]).toBe(code);
    expect(root.textContent).toContain('KeeWebX Relay (TURN) allowed');
    await act(() => events.retrying?.());
    expect(root.textContent).toContain('Retrying the connection');
    expect(root.textContent).not.toContain('Trying KeeWebX Relay');
    await act(() => events.negotiating?.());
    expect(root.textContent).toContain('Connecting directly');
    await act(() => events.retrying?.('relay'));
    expect(root.textContent).toContain('Trying KeeWebX Relay');
    expect(root.textContent).toContain('Allow KeeWebX Relay on the other device too.');
    expect(requestRelay).not.toHaveBeenCalled();
    await act(() => events.compare('1234567890'));
    expect(root.textContent).toContain('within 24 hours');
    await act(() => events.requested?.());
    expect(added).not.toHaveBeenCalled();
});

test('owner direct invitations still report a completed link', async () => {
    await openAdd('owner');
    expect(root.textContent).not.toContain('Headless backup node');
    expect(root.textContent).not.toContain('Join existing network');
    await click('Show QR code');
    await act(() => events.invite(ownerCode()));
    expect(buttons()).not.toContain(switchToConnect);
    await act(() => events.paired(inviter));
    expect(added).toHaveBeenCalledWith(inviter);
    expect(stop).toHaveBeenCalledTimes(1);
});
