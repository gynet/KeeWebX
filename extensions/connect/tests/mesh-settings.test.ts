import { expect, mock, test } from 'bun:test';
import type { ConnectVaultBinding } from 'app/extension-host/sync-contribution';

mock.module('app/i18n', () => ({ t: (key: string) => key }));
mock.module('app/vault-location', () => ({ vaultDisplayName: () => 'Synthetic' }));
const { ConnectApprovalSession } = await import('../app/mesh/settings');
type View = Parameters<ConstructorParameters<typeof ConnectApprovalSession>[1]>[0];

function fixture(overrides: Partial<ConnectVaultBinding> = {}) {
    const host = new AbortController();
    const views: View[] = [];
    let ready!: () => void;
    const invitation = new Promise<void>(resolve => { ready = resolve; });
    const session = new ConnectApprovalSession({ status: 'ready', signal: new AbortController().signal }, view => {
        views.push(view);
        if (view.invitation) ready();
    });
    const ownerKey = '04' + '1'.repeat(128);
    const db = {};
    // Run the real invitation flow. No packet leaves the in-memory transport.
    const close = mock(async () => {});
    const open = mock(() => ({ close, async send() { throw Error('Unexpected peer'); } }));
    const binding = {
        signal: host.signal, role: 'owner', current: () => true, async verifyDirectory() {},
        nodes: [{ key: 'node', name: 'Headless' }], members: [{ key: 'member', name: 'Phone' }],
        transport: { open }, network: { relays: [], stun: [] }, identity: { publicKey: ownerKey },
        database: () => db,
        directory: () => ({
            network: { phase: 'joined', role: 'owner', revision: 1, networkId: '2'.repeat(64), ownerKey },
            devices: [{ key: 'node' }, { key: 'member' }]
        }),
        ...overrides
    } as ConnectVaultBinding;
    return { session, host, views, invitation, open, close, start: () => session.start(async () => binding) };
}

test('inactive, aborted and incomplete vault bindings expose no pairing action', async () => {
    for (const override of [{ current: () => false }, { signal: AbortSignal.abort() }, { nodes: [] }, { members: [] }]) {
        const f = fixture(override);
        await f.start();
        expect(f.views.at(-1)?.action).toBeUndefined();
        await f.session.run('invite', 'node', 'member');
        expect(f.open).not.toHaveBeenCalled();
    }
});

test('a Member can only receive and an owner must select eligible peers in the right roles', async () => {
    for (const [node, member] of [['', 'member'], ['node', ''], ['member', 'node'], ['node', 'other']]) {
        const f = fixture();
        await f.start();
        expect(f.views.at(-1)?.action).toBe('invite');
        await f.session.run('invite', node, member);
        expect(f.open).not.toHaveBeenCalled();
        expect(f.views.some(view => view.invitation)).toBe(false);
    }
    const member = fixture({ role: 'member', members: [] });
    await member.start();
    expect(member.views.at(-1)?.action).toBe('receive');
    await member.session.run('invite', 'node', 'member');
    expect(member.open).not.toHaveBeenCalled();
    member.session.close();
});

for (const cancel of ['close panel', 'lose access']) {
    test(cancel + ' cancels a pending invitation and stale actions cannot restart it', async () => {
        const f = fixture();
        await f.start();
        const pending = f.session.run('invite', 'node', 'member');
        await Promise.race([f.invitation, pending]);
        expect(f.views.at(-1)?.invitation).toBeTruthy();
        const opened = f.open.mock.calls.length;
        expect(opened).toBeGreaterThan(0);
        const count = f.views.length;
        if (cancel === 'close panel') f.session.close();
        else f.host.abort();
        await pending;
        await f.session.run('invite', 'node', 'member');
        expect(f.close).toHaveBeenCalledTimes(opened);
        expect(f.open).toHaveBeenCalledTimes(opened);
        if (cancel === 'close panel') expect(f.views).toHaveLength(count);
        else {
            expect(f.views.at(-1)?.invitation).toBeUndefined();
            expect(f.views.at(-1)?.action).toBeUndefined();
        }
    });
}
