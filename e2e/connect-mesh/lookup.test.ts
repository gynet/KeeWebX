import { expect, spyOn, test } from 'bun:test';
import { Kdbx, ProtectedValue } from '../../core/db';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { withLookupClient, type EntryMatch } from '../../shared/connect/src/mesh/lookup-client';
import { wire } from '../../shared/connect/tests/pair-wire';
import { generateIdentity, identity, nonce } from '../../shared/crypto/src';
import { openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';
const username = 'demo@example.test';
const network = { relays: [], stun: [] };

async function vault(name: string) {
    const source = await openDemoVault(origin);
    source.meta.name = name;
    const logins = source.getDefaultGroup().groups.find(group => group.name === 'Logins')!;
    const entry = source.createEntry(logins);
    entry.fields.set('Title', 'Billing');
    entry.fields.set('UserName', username);
    entry.fields.set('URL', origin + '/accounts/billing?from=portal');
    entry.fields.set('Password', ProtectedValue.fromString('synthetic-' + name));
    const db = await Kdbx.load(await source.save(), source.credentials);
    expect(db.versionMajor).toBe(4);
    return { db };
}

for (const decision of ['allow', 'deny', 'edit']) {
    test('signed lookup selects one of four same-username KDBX logins · ' + decision, async () => {
        const [personal, work, withheld] = await Promise.all(['Personal', 'Work', 'Withheld'].map(vault));
        const entries = [personal, work, withheld].flatMap(file => [...file.db.getDefaultGroup().allEntries()]);
        const billing = [...work.db.getDefaultGroup().allEntries()].find(e => e.fields.get('Title') === 'Billing')!;
        const password = billing.fields.get('Password') as ProtectedValue;
        const owner = await identity(await generateIdentity());
        const keys = await generateIdentity();
        const clientKey = (await identity(keys)).publicKey;
        const link = { ownerKey: owner.publicKey, clientKey, origin, admission: nonce(), networkId: nonce(), secret: nonce() };
        const { transport } = wire();
        const host = {
            transport, network,
            async lookup(admission: string, signal: AbortSignal) {
                if (admission !== link.admission) throw Error('Unknown admission');
                return { identity: owner, link, signal, files: [personal, work],
                    current: () => !signal.aborted, async verify() {} };
            }
        };
        const secrets = entries.flatMap(entry =>
            [...entry.fields.values()].filter((v): v is ProtectedValue => v instanceof ProtectedValue));
        const reads = secrets.map(value => spyOn(value, 'getBinary'));
        const opened = () => reads.flatMap((read, i) => read.mock.calls.map(() => secrets[i]));
        const reviews: unknown[] = [], delivered: unknown[] = [];
        let beforeSelection: unknown;
        let rows: readonly EntryMatch[] = [];
        const cancel = new AbortController();
        const { signal } = cancel;
        try {
            const server = serveKdbxLookup(host, link.admission, signal, {
                name: file => file.db.meta.name!,
                async confirm(review) {
                    reviews.push({ review, opened: opened() });
                    // Same object, account and timestamp. The listed password has changed.
                    if (decision === 'edit') password.value[0] ^= 1;
                    return decision !== 'deny';
                }
            });
            const browser = withLookupClient({
                transport, network, profile: { link, keys }, provider: { id: owner.publicKey, name: 'Laptop' },
                signal, origin, timeoutMs: 2500, current: () => !signal.aborted,
                async deliver(fields) { delivered.push(fields); }
            }, async client => {
                rows = await client.query(origin);
                beforeSelection = { prompts: reviews.length, opened: opened(), fills: delivered.length };
                const selected = rows.find(row => row.vaultName === 'Work' && row.title === 'Billing');
                return selected && client.requestFill(selected);
            });
            const [, outcome] = await Promise.all([server, browser]);
            expect(beforeSelection).toEqual({ prompts: 0, opened: [], fills: 0 });
            expect(rows.map(row => [row.vaultName, row.title, row.username]).sort()).toEqual([
                ['Personal', 'Billing', username], ['Personal', 'Demo login', username],
                ['Work', 'Billing', username], ['Work', 'Demo login', username]
            ]);
            expect(reviews).toEqual([{ opened: [],
                review: { clientKey, origin, username, title: 'Billing', vaultName: 'Work' } }]);
            const metadata = JSON.stringify([rows, reviews]);
            for (const hidden of ['password', 'synthetic-', 'demo-only-123', 'provider-only-demo-field', 'matchToken',
                'from=portal', ...entries.map(entry => entry.uuid.id)]) expect(metadata).not.toContain(hidden);
            const approved = decision === 'allow';
            expect(outcome).toBe(approved ? 'filled' : 'denied');
            expect(opened()).toEqual(approved ? [password] : []);
            expect(delivered).toEqual(approved ? [{ username, password: 'synthetic-Work' }] : []);
        } finally {
            cancel.abort();
            for (const read of reads) read.mockRestore();
        }
    });
}
