import { afterAll, expect, mock, test } from 'bun:test';
import { pair } from '@keewebx/p2p/pairing';
import type { PairTransport } from '@keewebx/p2p/transport';
import { link, me, network } from '../../../shared/p2p/tests/link';
import { devicePairing } from '../device-pairing';
import type { Device } from '../store';

const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
const page = Object.assign(new EventTarget(), { hidden: false });
Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
afterAll(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
});

function hide(hidden: boolean) {
    page.hidden = hidden;
    page.dispatchEvent(new Event('visibilitychange'));
}

// Exercise the actual pairing protocol with an in-memory device directory.
// Neither side has an app model, vault, catalog or sharing service.
async function headlessInvitation() {
    const wire = link();
    // Pairing identifies Headless only when both channels negotiate a live catalog.
    const transport: PairTransport = {
        open: (...args) => ({ ...wire.transport.open(...args), liveCatalog: true })
    };
    const nodeSaved = mock(async () => {});
    let invite = '';
    const node = await me();
    const issuer = await pair(transport, node, 'device', network, undefined, {
        role: 'headless', current: () => true, invite(text) { invite = text; },
        compare() {}, paired: nodeSaved, failed() {}, complete() {}
    });
    return { wire, transport, nodeSaved, invite, issuer, key: node.publicKey };
}

test.each(['resume', 'cancel', 'changed'])(
    'a replacement waits after each read and the confirmation before join (%s)', async action => {
        const { wire, transport, nodeSaved, invite, issuer, key } = await headlessInvitation();
        let old = { key, secret: 'old', name: 'Old alias' };
        const steps: string[] = [];
        const find = async () => {
            steps.push(page.hidden ? 'hidden read' : 'read');
            hide(true);
            return old;
        };
        const commit = mock(async (device: Device) => device);
        const failed = mock(() => {});
        const paired = mock(() => {});
        let waiting = Promise.withResolvers<void>();
        const attempt = devicePairing({
            transport, network, name: 'Browser', active: () => true,
            identity: me, devices: { find, commit }, installed() {}, ended() {}
        }, {
            invite() {}, current: () => true, compare() {}, paired, failed,
            awaitingForeground() { waiting.resolve(); },
            async confirmReplacement() {
                steps.push(page.hidden ? 'hidden prompt' : 'prompt');
                hide(true);
                return true;
            }
        });
        try {
            const scanner = await attempt.start(invite);
            await wire.handshake();
            await issuer.accept!();
            const approval = wire.step();
            const expected: string[] = [];
            for (const step of ['read', 'prompt', 'read']) {
                await Promise.race([waiting.promise, approval]);
                expect(failed).not.toHaveBeenCalled();
                expect(page.hidden).toBe(true);
                expected.push(step);
                expect(steps).toEqual(expected);
                expect(wire.queue).toHaveLength(0);
                expect(commit).not.toHaveBeenCalled();
                if (step === 'prompt' && action === 'changed') old = { ...old, secret: 'other tab' };
                if (step === 'prompt' && action === 'cancel') {
                    scanner.stop();
                    break;
                }
                waiting = Promise.withResolvers<void>();
                hide(false);
            }
            await approval;
            await wire.drain();
            if (action === 'resume') wire.endpoints.at(-1)!.events.closed();
            const count = action === 'resume' ? 1 : 0;
            expect(nodeSaved).toHaveBeenCalledTimes(count);
            expect(commit).toHaveBeenCalledTimes(count);
            expect(paired).toHaveBeenCalledTimes(count);
            if (action === 'changed') expect(failed).toHaveBeenCalledWith('changed');
            else expect(failed).not.toHaveBeenCalled();
        } finally {
            attempt.cancel();
            issuer.stop();
            hide(false);
        }
    });

test.each(['resume', 'stop', 'lock', 'disconnect'])(
    'a scanner holds approval until foreground and handles %s', async action => {
        const { wire, transport, nodeSaved, invite, issuer } = await headlessInvitation();
        let active = true;
        const find = mock(async () => undefined);
        const commit = mock(async (device: Device) => device);
        const paired = mock(() => {});
        const failed = mock(() => {});
        const ended = mock(() => {});
        const waiting = Promise.withResolvers<void>();
        const attempt = devicePairing({
            transport, network, name: 'Browser', active: () => active,
            identity: me, devices: { find, commit }, installed() {}, ended
        }, {
            invite() {}, current: () => true, compare() {}, paired, failed,
            awaitingForeground: waiting.resolve
        });
        try {
            const scanner = await attempt.start(invite);
            await wire.handshake();
            hide(true);
            await issuer.accept!();
            const approval = wire.step();
            await Promise.race([waiting.promise, approval]);
            expect(failed).not.toHaveBeenCalled();
            expect(find).not.toHaveBeenCalled();
            expect(wire.queue).toHaveLength(0);
            if (action === 'stop') scanner.stop();
            if (action === 'lock') active = false;
            if (action === 'disconnect') wire.endpoints.at(-1)!.events.closed();
            hide(false);
            await approval;
            await wire.drain();
            if (action === 'resume') wire.endpoints.at(-1)!.events.closed();
            const count = action === 'resume' ? 1 : 0;
            expect(find).toHaveBeenCalledTimes(count);
            expect(nodeSaved).toHaveBeenCalledTimes(count);
            expect(commit).toHaveBeenCalledTimes(count);
            expect(paired).toHaveBeenCalledTimes(count);
            expect(failed).toHaveBeenCalledTimes(action === 'lock' || action === 'disconnect' ? 1 : 0);
            expect(ended).toHaveBeenCalledTimes(1);
        } finally {
            attempt.cancel();
            issuer.stop();
            hide(false);
        }
    });
