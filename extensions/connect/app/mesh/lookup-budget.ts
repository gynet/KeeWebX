export const maxLookupVaults = 32;
const interval = 60_000;
const maxSearches = 10;
const maxBrowsers = 64;

/** A signed browser shares one sliding window across lookup and direct fill.
 * Retain only public keys and monotonic timestamps, never leases or matches. */
export class LookupBudget {
    private readonly searches = new Map<string, number[]>();

    constructor(private readonly now = () => performance.now()) {}

    take(clientKey: string) {
        const now = this.now();
        const cutoff = now - interval;
        for (const [key, times] of this.searches) {
            while (times.length && times[0] <= cutoff) times.shift();
            if (!times.length) this.searches.delete(key);
        }
        const times = this.searches.get(clientKey) ?? [];
        // Refuse new keys at capacity. Evicting live counters would let churn reset a limit.
        if (times.length >= maxSearches || (!times.length && this.searches.size >= maxBrowsers)) return false;
        times.push(now);
        this.searches.set(clientKey, times);
        return true;
    }
}

// Renewing a listener, panel, or permission must not reset the App's budget.
const budgets = new WeakMap<object, LookupBudget>();

export function allowVaultSearch(clientKey: string, count: number) {
    if (!Number.isSafeInteger(count) || count < 1 || count > maxLookupVaults) return false;
    const app = globalThis.window ?? globalThis;
    let budget = budgets.get(app);
    if (!budget) {
        budget = new LookupBudget();
        budgets.set(app, budget);
    }
    return budget.take(clientKey);
}
