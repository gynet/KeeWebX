import { expect, test } from 'bun:test';
import type { ConnectProfile, FillGrant } from '@keewebx/connect-sdk/mesh/client';
import { PendingGrant, takeGrant } from '../client/mesh/pending-grant';

function sample() {
    const link = { clientKey: 'client', admission: crypto.randomUUID(), networkId: 'network', ownerKey: 'owner' };
    const issued = Date.now() - 100;
    return { profile: { link } as ConnectProfile, grant: { ...link, issued, expires: issued + 120_000 } as FillGrant };
}

test('two simultaneous companion tabs cannot both claim a pending grant', async () => {
    const { profile, grant } = sample();
    const updates: string[] = [];
    const pending = new PendingGrant(profile, grant, text => updates.push(text));
    const cancel = new AbortController();
    try {
        const tabs = [takeGrant(profile, cancel.signal), takeGrant(profile, cancel.signal)];
        expect(await Promise.race(tabs)).toEqual(grant);
        await Bun.sleep(25);
        cancel.abort();
        const results = await Promise.allSettled(tabs);
        expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
        expect(updates).toEqual(['Request sent for approval']);
    } finally { pending.close(); }
});

test('a closed, cancelled or unrelated pairing cannot yield a grant', async () => {
    const { profile, grant } = sample();
    const pending = new PendingGrant(profile, grant, () => {});
    try {
        await expect(takeGrant(sample().profile, AbortSignal.timeout(50))).rejects.toThrow();
        await expect(takeGrant(profile, AbortSignal.abort())).rejects.toBeDefined();
        pending.close();
        await expect(takeGrant(profile, AbortSignal.timeout(50))).rejects.toThrow();
    } finally { pending.close(); }
});

test('wrong owner, network, admission, client or lifetime cannot open a channel', () => {
    const { profile, grant } = sample();
    for (const change of [
        { networkId: 'other' }, { admission: 'other' }, { clientKey: 'other' }, { ownerKey: 'other' },
        { expires: Date.now() }, { expires: NaN }, { issued: Date.now() + 5000 },
        { expires: grant.issued + 120_001 }
    ]) {
        expect(() => new PendingGrant(profile, { ...grant, ...change }, () => {})).toThrow();
    }
});
