import { expect, test } from 'bun:test';
import { AppFillApproval, type ApprovalHost } from '../app/mesh/approval';

const origin = 'https://login.example';
const request = { id: '1'.repeat(64), origin, peerKey: '04' + '2'.repeat(128) };
function scenario() {
    const state = { epoch: 1, unlocked: true, prompted: 0, reads: 0, answer: true, controller: new AbortController(),
        entry: { id: '1', account: 'demo', revision: 'A', origin } };
    const host: ApprovalHost = {
        epoch: () => state.epoch,
        permits: (key, site) => state.unlocked && key === request.peerKey && site === origin,
        select: () => state.entry,
        async confirm(_, pin) {
            ++state.prompted;
            expect(Object.keys(pin).sort()).toEqual(['account', 'id', 'origin', 'revision']);
            return state.answer;
        },
        read() { ++state.reads; return { username: state.entry.account, password: 'sample', notes: 'never return' }; }
    };
    const gate = new AppFillApproval(host);
    return { state, decide: (r = request) => gate.decide(r, state.controller.signal) };
}
test('only a matching origin and pinned peer can prompt, rejection never reads', async () => {
    const { state, decide } = scenario();
    expect(await decide({ ...request, origin: origin + '.example' })).toBeNull();
    expect(await decide({ ...request, peerKey: 'other' })).toBeNull();
    state.entry.origin = origin + ':8080';
    expect(await decide()).toBeNull();
    expect(state.prompted).toBe(0);
    state.entry.origin = origin;
    state.answer = false;
    expect(await decide()).toBeNull();
    expect(state.reads).toBe(0);
});
test('approval pins the original selection, exposes exactly two fields once', async () => {
    const { state, decide } = scenario();
    const grant = await decide();
    expect(state.reads).toBe(0);
    expect(grant!.read()).toEqual({ username: 'demo', password: 'sample' });
    expect(() => grant!.read()).toThrow();
    expect(state.reads).toBe(1);
    state.unlocked = false;
    expect(grant!.current()).toBe(false);
});
for (const change of ['lock', 'revoke and grant again', 'edit', 'replace', 'cancel']) {
    test(change + ' invalidates pending and completed decisions before reading', async () => {
        const { state, decide } = scenario();
        const grant = await decide();
        const pending = decide();
        switch (change) {
            case 'lock': state.unlocked = false; break;
            case 'revoke and grant again': ++state.epoch; break;
            case 'edit': state.entry.revision = 'B'; break;
            case 'replace': state.entry.id = '2'; break;
            case 'cancel': state.controller.abort(); break;
        }
        expect(await pending).toBeNull();
        expect(grant!.current()).toBe(false);
        expect(() => grant!.read()).toThrow();
        expect(state.reads).toBe(0);
    });
}
