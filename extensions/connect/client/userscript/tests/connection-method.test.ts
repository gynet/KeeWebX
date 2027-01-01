import { describe, expect, test } from 'bun:test';
import { MethodRouter, parseChoice, type Gate, type Method } from '../src/connection-method';

function selection(method: Method) {
    return { method, revision: crypto.randomUUID() };
}

describe('unified requester', () => {
    test('defaults only an absent preference and rejects malformed or injected routes', () => {
        expect(parseChoice(undefined).method).toBe('web-tab');
        for (const value of [null, true, 'mesh', {}, { method: 'mesh' },
            { method: 'web-tab', revision: 'initial' }, { ...selection('mesh'), method: 'https://outside.test/' }]) {
            expect(() => parseChoice(value)).toThrow();
        }
        const safe = selection('mesh');
        expect(parseChoice({ ...safe, url: 'https://outside.test/', paired: true })).toEqual(safe);
    });

    test('switch cancels before mounting, approvals cannot survive a round trip', async () => {
        let chosen = parseChoice(undefined);
        const gates: Gate[] = [], log: string[] = [];
        const router = new MethodRouter((method, gate) => {
            gates.push(gate);
            log.push(method);
            gate.signal.addEventListener('abort', () => log.push('stop ' + method));
        }, async () => chosen);
        await router.refresh();
        await router.refresh();
        expect(await gates[0].current()).toBe(true);
        chosen = selection('mesh');
        await router.refresh();
        chosen = selection('web-tab');
        await router.refresh();
        expect(log).toEqual(['web-tab', 'stop web-tab', 'mesh', 'stop mesh', 'web-tab']);
        expect(await gates[0].current()).toBe(false);
        expect(await gates[1].current()).toBe(false);
        expect(await gates[2].current()).toBe(true);
        router.stop();
        expect(await gates[2].current()).toBe(false);
    });

    test('a failed mount aborts the partial provider and allows a clean retry', async () => {
        const choice = selection('mesh');
        const gates: Gate[] = [];
        const router = new MethodRouter((_, gate) => {
            gates.push(gate);
            if (gates.length === 1) throw Error('Mount failed');
        }, async () => choice);
        await expect(router.refresh()).rejects.toThrow('Mount failed');
        expect(gates[0].signal.aborted).toBe(true);
        await router.refresh();
        expect(await gates[1].current()).toBe(true);
    });

    test('a lost change event never authorizes a late password write', async () => {
        let chosen = selection('mesh');
        let pending!: Gate;
        const router = new MethodRouter((_, gate) => { pending = gate; }, async () => chosen);
        await router.refresh();
        chosen = selection('mesh');
        expect(await pending.current()).toBe(false);
        expect(pending.signal.aborted).toBe(true);
    });

    test('reading a failed preference blocks the old request without falling back to Web Tab', async () => {
        const mounted: Method[] = [];
        let available = true, pending!: Gate;
        const router = new MethodRouter((method, gate) => { mounted.push(method); pending = gate; }, async () => {
            if (!available) throw Error('Unreachable');
            return selection('mesh');
        });
        await router.refresh();
        available = false;
        expect(await pending.current()).toBe(false);
        await expect(router.refresh()).rejects.toThrow('Unreachable');
        expect(mounted).toEqual(['mesh']);
        expect(pending.signal.aborted).toBe(true);
    });

    test('late navigation and out-of-order preference reads cannot resurrect the wrong provider', async () => {
        const mounted: Method[] = [], reads: ((choice: ReturnType<typeof selection>) => void)[] = [];
        const router = new MethodRouter(method => mounted.push(method),
            () => new Promise(resolve => reads.push(resolve)));
        const web = router.refresh(), mesh = router.refresh();
        reads[1](selection('mesh'));
        await mesh;
        reads[0](selection('web-tab'));
        await web;
        const late = router.refresh();
        router.stop();
        reads[2](selection('web-tab'));
        await late;
        expect(mounted).toEqual(['mesh']);
    });
});
