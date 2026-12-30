import { expect, test } from 'bun:test';
import type { DeviceRoster } from '@keewebx/mesh';
import { editorAllowed, memberAdmission } from '../editor-authorization';
import type { EditorPolicy } from '../editor-policy';

function fixture() {
    const members = ['owner', 'local', 'remote'].map(key => ({ key, name: key, admission: key + '-stay' }));
    const roster: DeviceRoster = { networkId: 'network', ownerKey: 'admin', members, signature: '', version: 1 };
    const policy: EditorPolicy = {
        networkId: roster.networkId, owner: 'owner', ownerAdmission: 'owner-stay', vault: 'vault',
        version: 1, signature: '', members: [
            { key: 'admin', admission: null, id: 'admin-offer' },
            ...members.slice(1).map(({ key, admission }) => ({ key, admission, id: key + '-offer' }))
        ]
    };
    return { roster, policy };
}

test('only the network owner has a null admission and can edit when explicitly granted', () => {
    const { roster, policy } = fixture();
    expect(memberAdmission(roster, 'admin')).toBeNull();
    expect(memberAdmission(roster, 'missing')).toBeUndefined();
    expect(editorAllowed(policy, roster, 'admin', 'admin-offer', 'local')).toBe(true);
    expect(editorAllowed(policy, roster, 'local', 'local-offer', 'admin')).toBe(true);
    policy.members.shift();
    expect(editorAllowed(policy, roster, 'local', 'local-offer', 'admin')).toBe(false);
});

test('both editors need distinct grants and the local offer must match', () => {
    const { roster, policy } = fixture();
    const allowed = (target: string) => editorAllowed(policy, roster, 'local', 'local-offer', target);
    expect(allowed('remote')).toBe(true);
    expect(allowed('local')).toBe(false);
    expect(allowed('owner')).toBe(false);
    expect(editorAllowed(policy, roster, 'local', 'remote-offer', 'remote')).toBe(false);
    roster.networkId = 'other';
    expect(allowed('remote')).toBe(false);
    roster.networkId = policy.networkId;
    policy.members.pop();
    expect(allowed('remote')).toBe(false);
});

test.each(['owner', 'local', 'remote'])('loss of browser membership invalidates access for %s', key => {
    const { roster, policy } = fixture();
    const allowed = () => editorAllowed(policy, roster, 'local', 'local-offer', 'remote');
    const member = roster.members.find(item => item.key === key)!;
    member.kind = 'headless';
    expect(memberAdmission(roster, key)).toBeUndefined();
    expect(allowed()).toBe(false);
    member.kind = 'mobile';
    expect(allowed()).toBe(true);
    member.admission = 'rejoined';
    expect(allowed()).toBe(false);
    roster.members = roster.members.filter(item => item.key !== key);
    expect(allowed()).toBe(false);
});
