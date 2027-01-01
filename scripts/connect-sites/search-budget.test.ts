import { afterEach, expect, setSystemTime, test } from 'bun:test';
import type { DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
import { SearchBudget } from './search-budget';

const timedOut: DiscoverySnapshot = {
    checking: false, accounts: [],
    sources: ['owner', 'member'].map(id => ({ provider: { id, name: id }, status: 'timeout', matches: [] }))
};

function fixture() {
    const stop = new AbortController();
    const budget = new SearchBudget(stop.signal);
    budget.presence.silent('owner');
    return { stop, budget };
}

afterEach(() => setSystemTime());

test('one silent retry uses the remainder of the original 60-second search', () => {
    const now = Date.now();
    setSystemTime(now);
    const { budget } = fixture();
    expect(budget.silentMs).toBe(5000);
    budget.presence.silent('member');
    setSystemTime(now + 5000);
    expect(budget.takeRetry(timedOut, 'silent')).toBe(true);
    expect(budget.silentMs).toBe(8000);
    setSystemTime(now + 13_000);
    expect(budget.remaining).toBe(47_000);
    expect(budget.takeRetry(timedOut, 'silent')).toBe(false);
    setSystemTime(now + 60_000);
    expect(budget.remaining).toBe(0);
});

test('a verified directory does not suppress the single retry for silent lookup channels', () => {
    const { budget } = fixture();
    budget.presence.silent('member');
    expect(budget.takeRetry(timedOut, 'verified')).toBe(true);
    expect(budget.silentMs).toBe(8000);
    expect(budget.takeRetry(timedOut, 'verified')).toBe(false);
    expect(budget.takeRetry(timedOut, 'silent')).toBe(false);
});

test('an incomplete or failed exchange, empty list, negotiating peer or unfinished scan prevents retry', () => {
    const { budget } = fixture();
    // A timeout without a silence report means negotiation already began.
    expect(budget.takeRetry(timedOut, 'verified')).toBe(false);
    expect(budget.takeRetry(timedOut, 'silent')).toBe(false);
    budget.presence.silent('member');
    expect(budget.takeRetry(timedOut, 'failed')).toBe(false);
    expect(budget.takeRetry(timedOut, 'pending')).toBe(false);
    expect(budget.takeRetry({ ...timedOut, sources: [] }, 'verified')).toBe(false);
    expect(budget.takeRetry({ ...timedOut, checking: true }, 'verified')).toBe(false);
    for (const status of ['ready', 'unavailable', 'pending', 'skipped', 'unconfirmed'] as const) {
        const source = { ...timedOut.sources[0], status };
        expect(budget.takeRetry({ ...timedOut, sources: [source] }, 'verified')).toBe(false);
    }
});

test('cancellation or expiry during reminder lookup cannot restart discovery', () => {
    for (const cancel of [true, false]) {
        const { stop, budget } = fixture();
        budget.presence.silent('member');
        if (cancel) stop.abort();
        else setSystemTime(Date.now() + 60_000);
        expect(budget.remaining).toBe(0);
        expect(budget.takeRetry(timedOut, 'verified')).toBe(false);
        expect(budget.takeRetry(timedOut, 'silent')).toBe(false);
    }
});
