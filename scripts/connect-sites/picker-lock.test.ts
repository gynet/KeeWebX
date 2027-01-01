import { expect, test } from 'bun:test';
import { claimPicker } from './picker-lock';

test('simultaneous picker claims never queue a later request or transfer ownership', async () => {
    let held = false;
    const requests: Promise<void>[] = [];
    const locks = {
        request(name: string, options: LockOptions, run: (lock: object | null) => Promise<void> | void) {
            expect(name).toBe('keewebx-connect-sites-picker');
            expect(options).toEqual({ ifAvailable: true });
            const request = Promise.resolve().then(async () => {
                if (held) return run(null);
                held = true;
                try { await run({}); } finally { held = false; }
            });
            requests.push(request);
            return request;
        }
    } as unknown as LockManager;
    const first = new AbortController();
    const second = new AbortController();
    expect(await Promise.all([claimPicker(first.signal, locks), claimPicker(second.signal, locks)])).toEqual([true, false]);
    first.abort();
    await Promise.all(requests);
    expect(held).toBe(false);
    expect(await claimPicker(first.signal, locks)).toBe(false);
    expect(await claimPicker(second.signal, locks)).toBe(true);
    second.abort();
    await Promise.all(requests);
    expect(held).toBe(false);
});
