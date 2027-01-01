import { check, encode, hash, isDigest } from '@keewebx/crypto';
import { normalizeDeviceName } from './session';
import type { Pair, PairEvents, PairFailure } from './pairing';

type Directory = { readonly name: string; readonly networkId: string; readonly ownerKey: string };
export type PairDeclaration =
    | ({ readonly role: 'owner' | 'member' } & Directory)
    | { readonly role: 'applicant' | 'headless'; readonly name: string }
    | { readonly role: 'connect'; readonly origin: string };

export interface PairReview {
    readonly key: string;
    readonly local: PairDeclaration;
    readonly remote: PairDeclaration;
    readonly kind: 'request' | 'membership' | 'backup' | 'connect';
    readonly networkId: string;
    readonly ownerKey: string;
    readonly origin?: string;
    readonly expiry: number;
}

export interface TemporaryPairEvents extends Pick<PairEvents,
    'current' | 'invite' | 'complete' | 'progress' | 'negotiating' | 'retrying'> {
    failed(reason?: PairFailure, incompatibleRole?: PairDeclaration['role']): void;
    declaration: PairDeclaration;
    /** Only a network owner with an active local provider can admit a browser. */
    connectOrigin?: string | ((origin: string) => boolean);
    /** Explicit local opt-out, distinct from a missing provider or an unsupported site. */
    connectDisabled?: boolean;
    compare(code: string, review: PairReview): void;
    beforeAccept?(review: PairReview): Promise<boolean>;
    paired(peer: Pair, review: PairReview): Promise<void>;
}

export const connectLifetime = 120_000;

// A distinct wire value in the signed declaration. It is deliberately not
// an HTTPS origin, so an existing site admission cannot acquire this scope.
export const browserScope = 'urn:keewebx:connect:sites:1';

function origin(value: string) {
    if (value === browserScope) return value;
    const url = new URL(value);
    check(value.length <= 160 && url.origin === value && url.protocol === 'https:' &&
        !url.hostname.endsWith('.'), 'invalid origin');
    return value;
}

// These fields are sent only as signed messages on a mutually authenticated
// temporary channel. Never accept a network, role or name from a QR code.
function fields(value: PairDeclaration) {
    if (value.role === 'connect') return ['connect', value.origin];
    if ('networkId' in value) return [value.role, value.name, value.networkId, value.ownerKey];
    return [value.role, value.name];
}

function declaration(frame: string[], key: string): PairDeclaration {
    const [role, label, networkId, ownerKey] = frame;
    if (role === 'connect') {
        check(frame.length === 2, 'invalid browser');
        return Object.freeze({ role, origin: origin(label) });
    }
    const name = normalizeDeviceName(label);
    check(name === label, 'invalid label');
    if (role === 'applicant' || role === 'headless') {
        check(frame.length === 2, 'invalid applicant');
        return Object.freeze({ role, name });
    }
    check(frame.length === 4 && (role === 'owner' || role === 'member') && isDigest(networkId) &&
        /^04[0-9a-f]{128}$/.test(ownerKey) && (role === 'owner') === (ownerKey === key), 'invalid membership');
    return Object.freeze({ role, name, networkId, ownerKey });
}

function purpose(local: PairDeclaration, remote: PairDeclaration, key: string, me: string,
    allowed?: TemporaryPairEvents['connectOrigin']) {
    const directory = 'networkId' in local ? local : remote;
    const client = directory === local ? remote : local;
    if (!('networkId' in directory) || 'networkId' in client) return;
    const { networkId, ownerKey } = directory;
    if (ownerKey === (directory === local ? key : me)) return;
    if (client.role === 'applicant') {
        const kind = directory.role === 'owner' ? 'membership' : 'request';
        return { kind, networkId, ownerKey } as const;
    }
    if (directory.role !== 'owner') return;
    if (client.role === 'headless') return { kind: 'backup', networkId, ownerKey } as const;
    if (client.role === 'connect' && (client === local || allowed === client.origin ||
        (typeof allowed === 'function' && allowed(client.origin) === true))) {
        return { kind: 'connect', networkId, ownerKey, origin: client.origin } as const;
    }
}

/** All frames here have passed session signature, sequence and channel checks. */
export class TemporaryConsent {
    readonly local: PairDeclaration;
    private readonly allowed?: TemporaryPairEvents['connectOrigin'];
    private readonly connectDisabled: boolean;
    private review?: PairReview;
    private refused?: PairDeclaration['role'];
    private binding?: string;
    private approving = false;
    private readonly started = Date.now();
    private deadline = Infinity;

    constructor(readonly events: TemporaryPairEvents, readonly me: string) {
        this.local = declaration(fields(events.declaration), me);
        this.connectDisabled = events.connectDisabled === true;
        if (this.connectDisabled) check(this.local.role === 'owner' && events.connectOrigin === undefined,
            'conflicting Connect policy');
        if (events.connectOrigin !== undefined) {
            check(this.local.role === 'owner', 'owner required');
            this.allowed = typeof events.connectOrigin === 'function' ? events.connectOrigin : origin(events.connectOrigin);
        }
    }

    get announcement() { return ['declare', ...fields(this.local)]; }
    get incompatibleRole() { return this.refused; }
    get notifyDisabled() { return this.connectDisabled && this.refused === 'connect'; }
    get reviewingOwner() { return this.local.role === 'connect' && this.review?.remote.role === 'owner'; }
    get pending() { return !this.review; }
    get digest() { return this.binding; }

    active() {
        return Date.now() >= this.started && performance.now() < this.deadline &&
            (!this.review || Date.now() < this.review.expiry);
    }

    async receive(frame: string[], key: string, transcript: string, issuing: boolean, expiry: number) {
        check(!this.review && !this.refused && frame[0] === 'declare' && isDigest(transcript), 'expected declaration');
        const remote = declaration(frame.slice(1), key);
        const target = purpose(this.local, remote, key, this.me, this.allowed);
        if (!target) {
            this.refused = remote.role;
            return;
        }
        if (target.kind === 'connect') expiry = Math.min(expiry, this.started + connectLifetime);
        this.deadline = performance.now() + Math.max(0, expiry - Date.now());
        const order = [fields(this.local), fields(remote)];
        if (!issuing) order.reverse();
        const binding = await hash(encode('kwx/pair/review/4', transcript, target.kind, ...order).buffer);
        check(!this.review && this.active() && this.events.current(), 'expired pairing');
        this.binding = binding;
        const review = this.review = Object.freeze({ local: this.local, remote, key, ...target, expiry });
        this.events.compare(binding.slice(0, 10).toUpperCase(), review);
        return expiry;
    }

    async approve() {
        check(this.review && this.binding && !this.approving && this.active(), 'not awaiting approval');
        this.approving = true;
        if (this.events.beforeAccept) check(await this.events.beforeAccept(this.review), 'refused');
        check(this.active() && this.events.current(), 'expired pairing');
        return this.binding;
    }

    async save(key: string, secret: string) {
        const review = this.review;
        check(this.approving && review?.key === key && this.active() && this.events.current(), 'inactive');
        const peer: Pair = { key, secret };
        // Only full members and storage nodes can ever receive a roster link.
        if (review.kind === 'membership' || review.kind === 'backup') {
            await this.events.paired({ ...peer, networkId: review.networkId, ownerKey: review.ownerKey, roster: true }, review);
        } else await this.events.paired(peer, review);
    }
}
