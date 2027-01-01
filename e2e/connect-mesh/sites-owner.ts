// One disposable owner, one signed browser grant and two sites in the same encrypted vault.
// Only the comparison, approval controls and read counters are exposed to Selenium.
import { Kdbx, ProtectedValue } from '../../core/db';
import { hash, nonce } from '../../shared/crypto/src';
import { ConnectMembers, type ConnectLease } from '../../shared/mesh/src/connect';
import { decodeInvitation } from '../../shared/p2p/src/qr';
import { browserScope, pairConnect } from '../../shared/connect/src/mesh/provider';
import { serveDirectories } from '../../extensions/connect/app/mesh/directory';
import { serveKdbxLookup } from '../../extensions/connect/app/mesh/kdbx-lookup';
import { LookupInactive, type LookupHost } from '../../extensions/connect/app/mesh/lookup';
import { lookupAudience, signLookup, verifyLookup } from '../../extensions/keewebx-mesh/autofill-records';
import { lookupReferences, lookupVersion } from '../../extensions/keewebx-mesh/lookup-references';
import { openOwnerDirectory } from './directory';
import { button, channel, decide, status } from './endpoint';
import { openDemoVault } from './vault';

declare const __CONNECT_LAB_LOGIN__: string;
declare const __CONNECT_LAB_OTHER__: string;
const login = __CONNECT_LAB_LOGIN__, otherLogin = __CONNECT_LAB_OTHER__;
const lifetime = new AbortController();
window.addEventListener('pagehide', () => lifetime.abort(), { once: true });
let reads = 0, approvals = 0, queries = 0;
let started = false;
const reminderTrial = location.search === '?reminders';
let offline: (() => void) | undefined;
let reopen: (() => void) | undefined;
let pauseLookup: (() => void) | undefined;
let resumeLookup: (() => void) | undefined;
let title = 'Demo login';

async function twoSiteVault() {
    const db = await openDemoVault(login);
    const other = db.createEntry(db.getDefaultGroup());
    other.fields.set('Title', 'Second login');
    other.fields.set('URL', otherLogin + '/account');
    other.fields.set('UserName', 'other@example.test');
    other.fields.set('Password', ProtectedValue.fromString('other-only-456'));
    const bytes = await db.save();
    return { db: await Kdbx.load(bytes, db.credentials), head: await hash(bytes) };
}

async function scan(qr: string) {
    if (!qr.startsWith('data:image/png;base64,')) throw Error('Expected a local QR screenshot');
    const image = new Image();
    image.src = qr;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const text = decodeInvitation(context.getImageData(0, 0, canvas.width, canvas.height));
    if (!text) throw Error('Missing QR');
    return text;
}

async function run(qr: string) {
    if (started) throw Error('Pairing already started');
    started = true;
    status('Scanning');
    const [browserRequest, file, owner] = await Promise.all([scan(qr), twoSiteVault(), openOwnerDirectory()]);
    const { identity, directory, verifyDirectory } = owner;
    const members = new ConnectMembers(identity, directory);
    lifetime.signal.addEventListener('abort', () => members.close(), { once: true });
    for (const entry of file.db.getDefaultGroup().allEntries()) {
        for (const field of entry.fields.values()) {
            if (!(field instanceof ProtectedValue)) continue;
            const read = field.getBinary.bind(field);
            field.getBinary = () => { reads++; return read(); };
        }
    }
    status('Pairing');
    let admission: ConnectLease | undefined;
    const link = await pairConnect({
        ...channel, identity, signal: lifetime.signal, origin: browserScope,
        intent: { temporary: true, name: 'Lab owner', networkId: members.networkId, browserRequest },
        invite() { throw Error('Unexpected invitation'); },
        confirm(code, cancel) {
            document.getElementById('compare')!.textContent = code;
            status('Compare codes');
            return decide(document.getElementById('pairing')!, 'accept', 'reject', cancel);
        },
        async prepareAdmission(candidate, cancel) {
            await verifyDirectory();
            admission = await members.admit(candidate, cancel);
        }
    });
    if (!admission) throw Error('Missing admission');
    const lease = admission;
    const signal = AbortSignal.any([lifetime.signal, lease.signal]);
    const current = () => !signal.aborted && lease.permits(link.clientKey, browserScope);
    const audience = await lookupAudience(link);
    const permission = { admission: link.admission, decision: nonce(), fileId: nonce(), vaultId: nonce(), copies: [] };
    const grant = { ...permission, lookup: await signLookup(identity, permission, audience) };
    const scope = { issuer: identity.publicKey, vaultId: grant.vaultId, decision: grant.decision, audience, head: file.head };
    const host: LookupHost<typeof file> = {
        ...channel,
        async lookup(id, session) {
            if (id !== grant.admission || !current()) throw Error('Inactive lookup');
            const live = () => !session.aborted && current();
            return {
                identity, link, files: [file], signal: session, current: live,
                async verify() {
                    await verifyDirectory();
                    await verifyLookup(identity.publicKey, grant);
                    if (!live()) throw Error('Revoked');
                },
                references: (_file, queryId, entryId) => lookupReferences(scope, queryId, entryId),
                version: (_file, queryId) => {
                    queries++;
                    return lookupVersion(scope, queryId, { ancestors: [], complete: true });
                }
            };
        }
    };
    const revoke = button('revoke');
    revoke.disabled = false;
    revoke.onclick = event => {
        if (!event.isTrusted || !current()) return;
        members.revoke(lease.member);
        revoke.disabled = true;
        status('Revoked');
    };
    const providers = [identity.publicKey];
    async function listen(active: AbortSignal) {
        while (current() && !active.aborted) {
            status('Ready');
            try {
                await serveKdbxLookup(host, link.admission, active, {
                    name: vault => vault.db.meta.name!,
                    reminders: {
                        async receive(offer) {
                            if (offer.type !== 'userscript' || offer.vapidPublicKey === link.clientKey) throw Error('Invalid sender');
                            // Synthetic token only. The lab adapter blocks every request before native fetch.
                            return { name: 'Lab phone', vapidPublicKey: offer.vapidPublicKey,
                                endpoint: reminderTrial ? 'https://web.push.apple.com/fixture_offline_only' : null,
                                expires: reminderTrial ? Date.now() + 120_000 : 0 };
                        }
                    },
                    async confirm(row, cancel) {
                        if (!current() || row.clientKey !== link.clientKey) return false;
                        const first = row.origin === login && row.username === 'demo@example.test' && row.title === title;
                        const second = row.origin === otherLogin && row.username === 'other@example.test' && row.title === 'Second login';
                        if (!first && !second) return false;
                        approvals++;
                        status('Approval required');
                        document.getElementById('site')!.textContent = row.origin;
                        document.getElementById('account')!.textContent = [row.username, row.title, row.vaultName].join(' · ');
                        return decide(document.getElementById('approval')!, 'approve', 'deny', cancel);
                    }
                });
            } catch (error) {
                if (!current() || error instanceof LookupInactive) return;
                await new Promise(resolve => setTimeout(resolve, 500));
            }
        }
    }
    function openPhone() {
        if (!current()) throw Error('Inactive pairing');
        const phone = new AbortController();
        const active = AbortSignal.any([signal, phone.signal]);
        void serveDirectories({ ...channel, identity, clients: [link], owner: true, signal: active, providers,
            verify: verifyDirectory, async updateProviders() { return providers; } }, active, current);
        function startLookup() {
            const lookup = new AbortController();
            void listen(AbortSignal.any([active, lookup.signal])).catch(() => status('Lookup failed'));
            pauseLookup = () => {
                lookup.abort();
                pauseLookup = undefined;
                resumeLookup = () => {
                    resumeLookup = undefined;
                    if (!active.aborted) startLookup();
                };
            };
        }
        startLookup();
        if (reminderTrial) offline = () => {
            phone.abort();
            offline = undefined;
            status('Offline');
            // Change visible metadata between sessions. A cached picker would retain the old title.
            const entry = [...file.db.getDefaultGroup().allEntries()].find(e => e.fields.get('Title') === title);
            if (!entry) throw Error('Missing fixture');
            title = 'Updated login';
            entry.fields.set('Title', title);
            entry.times.update();
            scope.head = nonce();
            reopen = () => { reopen = undefined; openPhone(); };
        };
    }
    openPhone();
}

const siteOwner = {
    run: (qr: string) => run(qr).catch(() => { status('Pairing failed'); throw Error('Pairing failed'); }),
    reads: () => reads, approvals: () => approvals,
    queries: () => queries,
    pauseLookup: () => pauseLookup?.(), resumeLookup: () => resumeLookup?.(),
    offline: () => offline?.(), reopen: () => reopen?.()
};
declare global { interface Window { siteOwner: typeof siteOwner } }
window.siteOwner = siteOwner;
