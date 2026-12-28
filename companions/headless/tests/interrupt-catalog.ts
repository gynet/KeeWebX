// One isolated Headless process per delivery. Only the transport is in memory.
// Use real profile files, the SQLite writer, the KDBX mirror and the peer's
// confirmation callback. Never inject a crash into a deployed executable.
import assert from 'node:assert/strict';
import { readdirSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from '@keewebx/crypto';
import type { PairTransport } from '@keewebx/p2p/transport';
import { catalog } from '@keewebx/sync/catalog';
import { link, network } from '../../../shared/p2p/tests/link';
import { openStore } from '../src';
import { kdbxBackups } from '../src/kdbx-backups';
import { openProfile } from '../src/profile';
import { servePeer } from '../src/serve';

const [root, stage] = process.argv.slice(2);
const { offer, secret } = JSON.parse(await Bun.stdin.text());
const directory = join(root, 'store'), backups = join(root, 'backups');
const profile = join(root, 'profile');
const { local, ensureCurrent } = await openProfile(profile);
const { local: browser } = await openProfile(join(root, 'sender'));
const bytes = await Bun.file(join(root, 'incoming.kdbx')).arrayBuffer();
const store = openStore(directory);
const wire = link();
const abort = new AbortController();
const replies: string[] = [];
let requested = false, confirmed = false;

function interrupt(point: string) {
    if (stage !== point) return;
    assert.equal(replies.length, 0);
    writeSync(1, point);
    process.kill(process.pid, 'SIGKILL');
}

const transport: PairTransport = {
    open(address, events, mode) {
        const channel = wire.transport.open(address, {
            ...events,
            async message(frame, payload) {
                if (requested && payload?.length) interrupt('receiving');
                await events.message(frame, payload);
            }
        }, mode);
        return { ...channel, liveCatalog: true };
    }
};
const running = servePeer({
    local, peer: { key: browser.publicKey, secret }, transport, network, signal: abort.signal,
    store: {
        ...store,
        putIfAbsent(snapshot, guard) {
            return store.putIfAbsent(snapshot, () => {
                guard();
                interrupt('before-commit');
            });
        }
    },
    backup: kdbxBackups(backups, profile, directory),
    current() {
        ensureCurrent();
        // The publisher rechecks the session after fsync and before rename.
        if (stage === 'before-rename' && readdirSync(backups).some(name => name.endsWith('.tmp'))) {
            interrupt(stage);
        }
    },
    diagnostic(event) {
        if (event === 'snapshot.requested') requested = true;
        if (event === 'snapshot.saved') interrupt('before-confirm');
        if (event === 'snapshot.confirmed') confirmed = true;
    },
    log() {}
}, async () => { throw Error('Unexpected retry during the test session'); });

async function pump(done: () => boolean) {
    const until = Date.now() + 5000;
    while (!done()) {
        if (Date.now() > until) throw Error('Catalog delivery timed out');
        if (wire.queue.length) await wire.step();
        else await Bun.sleep(1);
    }
}

await pump(() => wire.endpoints.length === 1);
const sender = await catalog(transport, browser, network, { key: local.publicKey, secret }, {
    current: () => true, async list() { return [offer]; }, async read() { return bytes.slice(0); },
    stored(_, head) { replies.push(head); },
    received() { throw Error('Unexpected reverse transfer'); }, changed() {}, closed() {}
});
await wire.handshake();
await pump(() => confirmed && replies.length > 0);
assert.deepEqual(replies, [await hash(bytes)]);
abort.abort();
sender.stop();
await running;
store.close();
writeSync(1, 'confirmed');
