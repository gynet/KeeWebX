import { networkHost } from './hostname';
import { checkTurn, type TurnGrant } from './turn';
export {
    createTurnGrant, createHeadlessTurnGrant, checkTurn, normalizeTurnUrl, turnExpiry, turnServer,
    type TurnGrant, type TurnInput, type TurnKind
} from './turn';

/** A pooled discovery service shares its retry budget across device sessions. */
export interface DiscoveryPolicy {
    cooldownMs(relays: readonly string[]): number;
    reserveEarlyRefresh(relays: readonly string[]): boolean;
}

/** One confidential, ordered, reliable channel. Callbacks run serially, after open returns.
 * Bindings identify the actual two endpoints of this channel, independently of signalling.
 * Never substitute a routing ID or a value supplied in a message for a channel binding.
 */
export interface PairTransport {
    readonly discovery?: DiscoveryPolicy;
    open(route: Route, events: ChannelEvents, mode?: DiscoveryMode): Channel;
}
// On retry send one complete offer/answer. A passive listener only responds to a retry.
export type DiscoveryMode = 'bundled' | 'passive';
/** Return a fresh list so an edited browser preference cannot change the preset. */
export function defaultDiscoveryRelays() {
    return ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];
}

// Old presets were persisted verbatim, just like user-edited lists.
// Suggest the missing service without silently contacting a new provider.
export function suggestedDiscoveryRelay({ relays }: Network) {
    const defaults = defaultDiscoveryRelays();
    if (relays.length === 2 && relays.every((url, i) => url === defaults[i])) return defaults[2];
}

export interface Network {
    relays: string[];
    stun: string[];
    /** Live capability. Never restore it from a serialized preference or a peer. */
    turn?: TurnGrant;
    /** Local consent to request hosted relay access. Never supplied by a peer. */
    requestRelay?(signal: AbortSignal): Promise<TurnGrant>;
    /** Use the initial room only for signalling. Never expose a direct data channel. */
    relayOnly?: boolean;
}
/** The effective local policy, independent of any previous connection's path. */
export function pairingMode(network: Network) {
    return network.turn ? 'custom' : network.requestRelay ? 'fallback' : 'direct';
}

export interface Route extends Network {
    room: string;
    secret: string;
    /** Local retry timing hint only. Does not grant TURN access or identify the active path. */
    recentRelay?: () => boolean;
    relayRoute?(signal: AbortSignal): Promise<Route>;
}
/** A transport interruption can be retried with a fresh authenticated session. */
export class ChannelInterrupted extends Error {}

export interface ChannelEvents {
    /** Existing live backup protocol, also used for Headless detection during pairing. */
    liveCatalog?: boolean;
    /** Interactive offers have no automatic download or storage receipts. */
    interactiveCatalog?: boolean;
    /** Optional per-vault reports between interactive members of a Mesh. */
    vaultReports?: boolean;
    /** Optional signed editor lists between interactive members of a Mesh. */
    editorPolicies?: boolean;
    /** Optional author metadata carried with an editor's snapshot. */
    revisionOrigin?: boolean;
    /** Advertise the protocol version only, never a name. */
    deviceNames?: boolean;
    /** A capability flag only. The actual client version belongs to the paired session. */
    deviceVersions?: boolean;
    /** Accept the optional component field on the existing device version message. */
    componentVersions?: boolean;
    /** Supports ownership transfer in a paired roster. This is not an authorization. */
    ownerTransfer?: boolean;
    /** An optional catalog protocol between a browser and a Headless member. */
    offlineVaults?: boolean;
    offlineRole?: 'browser' | 'headless';
    /** A remote description arrived. Answerers can signal when their reply is ready to send. */
    negotiating?(localAnswer?: Promise<void>, peerRequestsRelay?: boolean): void;
    unreachable?(reason: 'relay' | 'peer'): void;
    connected(localBinding: string, remoteBinding: string): Promise<void>;
    message(frame: unknown, payload?: Uint8Array): Promise<void>;
    closed(error?: unknown): void;
}
export interface Channel {
    /** Locally verified path of this channel. Unknown during ICE changes or when blocked. */
    readonly connectionPath?: 'direct' | 'relay';
    /** A local offer is gathering candidates or awaiting an answer. It does not prove presence. */
    readonly pendingLocalOffer?: boolean;
    /** Signal that a replacement connected, so discovery can discard the old offers. */
    readonly retireOffers?: () => void;
    /** True only after the current peer advertises live catalog support. */
    readonly liveCatalog?: boolean;
    readonly interactiveCatalog?: boolean;
    readonly vaultReports?: boolean;
    readonly editorPolicies?: boolean;
    readonly revisionOrigin?: boolean;
    readonly deviceNames?: boolean;
    readonly deviceVersions?: boolean;
    readonly componentVersions?: boolean;
    readonly ownerTransfer?: boolean;
    readonly offlineVaults?: boolean;
    /** Transport round-trip time in milliseconds. Does not acknowledge application messages. */
    ping?(): Promise<number>;
    /** Sessions check after signing. A buffering transport must recheck after
     * its last asynchronous route lookup, before dispatching to the wire.
     * The check must be repeatable if the route changes before dispatch. */
    send(frame: string[], payload?: Uint8Array, beforeDispatch?: () => Promise<void>): Promise<void>;
    close(): Promise<void>;
}
export const maxBytes = 32 * 1024 * 1024;
export const maxRevisionOriginBytes = 2048;

export function validateNetwork(network: Network): Network {
    if (!Array.isArray(network?.relays) || !Array.isArray(network.stun) ||
        !network.relays.length || network.relays.length > 8 || network.stun.length > 8) throw Error('network');
    for (const item of network.relays) {
        if (typeof item !== 'string' || !/^wss:\/\//i.test(item) || /[\s\\?#@]/.test(item)) throw Error('relay');
        const authority = /^wss:\/\/(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::[1-9][0-9]{0,4})?(?:\/|$)/i.exec(item);
        const url = new URL(item);
        if (!authority || networkHost(authority[1]) !== url.hostname) throw Error('relay');
        if (item.length > 512 || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
            throw Error('relay');
        }
    }
    for (const item of network.stun) {
        if (typeof item !== 'string') throw Error('stun');
        const match = /^stun:([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/i.exec(item);
        if (!match || Number(match[2]) > 65535) throw Error('stun');
        networkHost(match[1]);
    }
    if (network.turn !== undefined) checkTurn(network.turn);
    return network;
}
