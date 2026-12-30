import { normalizeDeviceName } from '@keewebx/p2p/session';

export const browserKinds = ['desktop', 'mobile'] as const;
type BrowserKind = typeof browserKinds[number];
export type MemberKind = BrowserKind | 'headless';
export type MemberLabel = { kind: BrowserKind | undefined } | { name: string };
export type SessionPresence = 'online' | 'connecting' | 'disconnected' | 'discovering' | 'failed';
export type Presence = SessionPresence | 'paused' | 'offline';

export type DisplayPresence = Presence | 'unconfirmed';

export const memberNameLimit = 50;

export function normalizeMemberName(value: string) {
    const name = value.trim().slice(0, memberNameLimit);
    return name ? normalizeDeviceName(name) : '';
}

export interface DeviceNames {
    /** Effective label for views and receipts. */
    name: string;
    alias?: string;
    proposedName?: string;
}

export function deviceNames(alias: string, proposal?: string): DeviceNames {
    const local = normalizeMemberName(alias);
    const proposedName = proposal ? normalizeDeviceName(proposal) : '';
    return {
        name: local || proposedName,
        ...(local ? { alias: local } : {}),
        ...(proposedName ? { proposedName } : {})
    };
}

// Older records only have a local name. Preserve that choice even when the
// peer later proposes the same string and subsequently changes it.
export function memberAlias(device: DeviceNames): string {
    return device.alias ?? (device.proposedName === undefined ? device.name : '');
}

interface NamedMember { key: string; name: string }

// A cleared alias intentionally overrides the older name saved on a receipt.
// Keep the historical name only when that device is no longer listed.
export function memberName(peer: NamedMember, directory: readonly NamedMember[]) {
    return directory.find(device => device.key === peer.key)?.name ?? peer.name;
}

export function memberKind(value: unknown): MemberKind | undefined {
    return value === 'headless' ? value : browserKinds.find(kind => kind === value);
}

// The reported form only refines the icon, never the role or the local label.
export function memberIcon(kind?: MemberKind, form?: 'mobile' | 'tablet' | 'desktop') {
    if (kind === 'headless') return 'server';
    if (kind === 'desktop') return 'desktop';
    if (form === 'tablet') return 'tablet';
    if (kind === 'mobile' || form === 'mobile') return 'mobile';
    return form === 'desktop' ? 'desktop' : 'browser';
}

// Headless is a pairing role, including for records that predate network IDs.
export function browserLabel(current: MemberKind | undefined, value: unknown): BrowserKind | undefined {
    const kind = memberKind(value);
    if (current === 'headless' || kind === 'headless' || kind !== value) throw Error('fixed peer role');
    return kind;
}

// Only current sessions count. A saved receipt, pending review or a reachable
// discovery service says nothing about whether a device is connected now.
export function presence(enabled: boolean, offline: boolean, session: SessionPresence): Presence {
    if (!enabled) return 'paused';
    return offline ? 'offline' : session;
}
