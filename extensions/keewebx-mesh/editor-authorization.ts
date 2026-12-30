import type { DeviceRoster } from '@keewebx/mesh';
import type { EditorPolicy } from './editor-policy';

export function memberAdmission(roster: DeviceRoster, key: string): string | null | undefined {
    if (key === roster.ownerKey) return null;
    const member = roster.members.find(device => device.key === key);
    return member?.kind === 'headless' ? undefined : member?.admission;
}

/** Check a verified policy against the current roster and this copy's source offer.
 * Direct synchronization with the vault owner uses the original share grant. */
export function editorAllowed(policy: EditorPolicy, roster: DeviceRoster, me: string,
    sourceId: string, targetKey: string): boolean {
    if (policy.networkId !== roster.networkId || targetKey === me || targetKey === policy.owner ||
        me === policy.owner || memberAdmission(roster, policy.owner) !== policy.ownerAdmission) return false;
    const local = memberAdmission(roster, me);
    const remote = memberAdmission(roster, targetKey);
    return local !== undefined && remote !== undefined &&
        policy.members.some(member => member.key === me && member.admission === local && member.id === sourceId) &&
        policy.members.some(member => member.key === targetKey && member.admission === remote);
}
