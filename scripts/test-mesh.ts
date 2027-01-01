import { resolve } from 'node:path';
import { runTestFile } from './test-isolated';

const root = resolve(import.meta.dir, '..');
const mesh = 'extensions/keewebx-mesh';
const sync = 'shared/sync';

function suites(workspace: string, ...names: string[]) {
    return names.map(name => ({ workspace, file: `tests/${name}.test.ts` }));
}

const modules = new Map([
    ['pairing', [
        ...suites(mesh, 'relay-only'),
        ...suites(mesh, 'catalog-invitation', 'mesh-invitation', 'member-invitation', 'invitation-image', 'pairing-focus', 'pairing-record', 'device-pairing'),
        ...suites('shared/p2p', 'pairing', 'temporary-pair', 'device-names', 'rtc-discovery', 'qr', 'relay-fallback', 'trystero')
    ]],
    ['members', [
        ...suites(mesh, 'connect-host', 'dependency'),
        ...suites(mesh, 'editor-policy', 'editor-authorization', 'editor-links'),
        ...suites(mesh, 'member-state', 'members', 'mesh-tabs', 'device-name', 'device-versions', 'device-directory-cache', 'last-seen', 'leave-vaults', 'withdrawal-state', 'withdrawn-vaults', 'roster-delivery', 'device-store', 'mesh-management', 'mesh-enrollment', 'mesh-removals', 'mesh-removal-delivery', 'mesh-selection'),
        ...suites(mesh, 'ownership', 'leave-network', 'shared-vaults', 'offline-vault-import', 'offline-vaults', 'join-channel', 'join-coordinator', 'join-forwarding', 'join-requests'),
        ...suites('shared/mesh', 'catalog-index', 'client-profile', 'device-network', 'device-roster', 'membership', 'network-catalog',
            'owner-transfer', 'roster-delivery')
    ]],
    ['versions', [
        ...suites(mesh, 'activity', 'activity-port', 'activity-sharing', 'vault-timeline', 'publication-plan', 'revision-resume', 'lookup-ancestry'),
        ...suites(sync, 'revision', 'revision-codec', 'revision-fetch', 'revision-history',
            'revision-queue', 'revision-transfer', 'history-transfer')
    ]],
    ['conflicts', [
        ...suites('core/vault', 'merge-notes', 'note-replay', 'vault-merge', 'vault-merge-fields'),
        ...suites(mesh, 'mesh-host', 'conflict-review')
    ]],
    ['sync', [
        ...suites('core/ui', 'sync-contribution', 'vault-sync-host', 'vault-version-changes'),
        ...suites(mesh, 'mesh-runtime', 'peer-catalogs', 'mesh-progress', 'received-backups', 'member-channel', 'member-sync', 'member-backups', 'member-exchange', 'owner-merge', 'vault-reports', 'mesh-services', 'connection-log', 'network-diagnostics'),
        ...suites(sync, 'offline', 'offline-catalog', 'catalog', 'catalog-withdraw', 'live-catalog', 'heartbeat', 'peer-session', 'peer-roster', 'compatibility', 'exchange', 'replication')
    ]],
    ['headless', [
        ...suites(mesh, 'headless-sync'),
        ...suites('companions/headless', 'catalog-backup', 'member-backup', 'member-roundtrip', 'kdbx-backups', 'inbox-client', 'inbox-cli', 'inbox-kdbx', 'follow', 'receiver', 'receiver-link',
            'history', 'concurrent-writers', 'recovery', 'diagnostics', 'node-command', 'offline-index', 'offline-vaults', 'pair-device', 'relay', 'serve', 'serve-network')
    ]]
]);

const usage = `Usage: bun run test:mesh [${[...modules.keys()].join(' ')}]`;

export function selectModules(names: string[]) {
    return [...new Set(names.length ? names : modules.keys())].map(name => {
        const files = modules.get(name);
        if (!files) throw new Error(`Unknown Mesh test module: ${name}\n${usage}`);
        return { name, files };
    });
}

async function main(args: string[]) {
    if (args.length === 1 && args[0] === '--help') {
        console.log(usage);
        return;
    }
    for (const { name, files } of selectModules(args)) {
        const start = performance.now();
        let passed = 0;
        for (const { workspace, file } of files) {
            if (await runTestFile(resolve(root, workspace), file, true)) passed++;
        }
        const elapsed = Math.round(performance.now() - start);
        console.log(`${name}: ${passed}/${files.length} test files passed (${elapsed} ms)`);
        if (passed !== files.length) process.exitCode = 1;
    }
}

if (import.meta.main) {
    try {
        await main(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
