import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBoundaries } from '../check-boundaries';

const project = fileURLToPath(new URL('../../', import.meta.url));
const patterns: string[] = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')).workspaces;

// Exercise real package names, export maps and symlink resolution without writing
// test imports into any application's source tree.
function check(sources: Record<string, string>) {
    const root = mkdtempSync(path.join(project, 'scripts/tests/.boundaries-'));
    function write(file: string, contents = '') {
        const target = path.join(root, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, contents);
    }
    const config = JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'bundler' } });
    try {
        mkdirSync(path.join(root, 'node_modules/@keewebx'), { recursive: true });
        for (const pattern of patterns) {
            for (const file of new Bun.Glob(pattern + '/package.json').scanSync({ cwd: project })) {
                const dir = path.dirname(file);
                const manifest = readFileSync(path.join(project, file), 'utf8');
                const pkg = JSON.parse(manifest);
                write(file, manifest);
                symlinkSync(path.join(root, dir), path.join(root, 'node_modules', pkg.name), 'junction');
                for (const target of Object.values(pkg.exports ?? {})) {
                    if (typeof target === 'string') write(path.join(dir, target));
                    else if (target && typeof target === 'object') {
                        for (const file of Object.values(target)) {
                            if (typeof file === 'string') write(path.join(dir, file));
                        }
                    }
                }
                if (pkg.exports?.['.'] !== './index.ts') {
                    write(dir + '/tsconfig.json', config);
                    write(dir + (dir === 'core/db' ? '/lib' : '/src') + '/index.ts');
                }
            }
        }
        write('extensions/tsconfig.json', JSON.stringify({ compilerOptions: {
            module: 'ESNext', moduleResolution: 'bundler', paths: { 'app/*': ['../core/ui/src/*'] }
        } }));
        write('extensions/connect/client/userscript/tsconfig.json', config);
        write('extensions/connect/client/userscript/src/index.ts');
        write('core/ui/src/extension-host/vault-sync.ts');
        write('core/vault/src/extension-host/registry.ts');
        write('core/vault/src/extension-host/storage.ts');
        write('core/ui/src/i18n.ts');
        for (const [file, text] of Object.entries(sources)) write(file, text);
        return checkBoundaries(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

test('workspace exports resolve to the right owner and nested packages are visited once', () => {
    const result = check({
        'core/ui/src/extension-host/vault-sync.ts': "require('@keewebx/mesh-extension')",
        'core/vault/src/extension-host/storage.ts': "import '@keewebx/webdav/storage'",
        'extensions/keewebx-mesh/index.ts': "import '@keewebx/p2p/browser'; import '@keewebx/linked-local-file/contract'",
        'extensions/keewebx-mesh/backup/storage.ts': "import '@keewebx/backup'",
        'extensions/webdav/storage.ts': "import '@keewebx/browser-auth'",
        'extensions/connect/index.ts': "import './server'; import 'app/i18n'",
        'extensions/connect/client/userscript/src/index.ts': "import '@keewebx/diagnostics'",
        'shared/sync/src/index.ts': "import type { Guard } from '@keewebx/mesh'; export { type Guard } from '@keewebx/mesh'",
        'shared/mesh/src/index.ts': "import '@keewebx/crypto'",
        'shared/backup/src/index.ts': "import '@keewebx/crypto'",
        'companions/headless/src/index.ts': "import '@keewebx/sync/revision'; import 'bun:sqlite'; import '@keewebx/p2p/headless'",
        'extensions/connect/tests/ignored.ts': "import '@keewebx/missing'",
        'extensions/webdav/ignored.spec.ts': "import '@keewebx/missing'",
        'extensions/themes/node_modules/ignored/index.ts': "import '@keewebx/missing'"
    });
    expect(result).toEqual({ errors: [], checked: 16 });
});

test('only the host binds provider UI and providers import host interfaces as types', () => {
    const { errors } = check({
        'core/ui/src/extension-host/bundled-panels.ts': "import '@keewebx/themes'; import '@keewebx/webdav'",
        'core/ui/src/extension-host/storage-contribution.ts': '',
        'core/ui/src/extension-host/library-contribution.ts': '',
        'core/ui/src/extension-host/dependency-contract.ts': '',
        'extensions/connect/index.ts': "import type { DependencyResolution } from 'app/extension-host/dependency-contract'",
        'extensions/keewebx-mesh/index.ts': "import 'app/extension-host/dependency-contract'",
        'core/ui/src/unlock.ts': "import '@keewebx/webdav'; import '@keewebx/linked-local-file/contract'",
        'extensions/webdav/index.ts': "import type { RemoteStorage } from 'app/extension-host/storage-contribution'",
        'extensions/themes/index.ts': "import 'app/extension-host/library-contribution'"
    });
    expect(errors.sort()).toEqual([
        'core/ui/src/unlock.ts:1: Bind extension UI in extension-host before using it in a page (@keewebx/webdav)',
        'extensions/keewebx-mesh/index.ts:1: Import this host contract as a type (app/extension-host/dependency-contract)',
        'extensions/themes/index.ts:1: Import this host contract as a type (app/extension-host/library-contribution)'
    ]);
});

test('the browser extension cannot import the native WebRTC implementation', () => {
    const { errors } = check({ 'extensions/keewebx-mesh/index.ts': "import '@keewebx/p2p/headless'" });
    expect(errors).toEqual([
        'extensions/keewebx-mesh/index.ts:1: Only the headless companion may use the native transport (@keewebx/p2p/headless)'
    ]);
});

test('a parent cannot lend its permissions to a nested workspace', () => {
    const { errors } = check({
        'extensions/keewebx-mesh/backup/index.ts': "import '@keewebx/p2p/browser'",
        'extensions/webdav/browser-auth/index.ts': "import '../storage'",
        'extensions/connect/client/src/index.ts': "import '../../server'",
        'extensions/connect/diagnostics/src/index.ts': "import '@keewebx/crypto'",
        'extensions/connect/client/userscript/src/index.ts': "import '@keewebx/connect'"
    });
    expect(errors.sort()).toEqual([
        'extensions/keewebx-mesh/backup/index.ts:1: Only KeeWebX Mesh may use the browser transport (@keewebx/p2p/browser)',
        'extensions/webdav/browser-auth/index.ts:1: Use the public extension package entry point (../storage)',
        'extensions/connect/client/src/index.ts:1: Use the public extension package entry point (../../server)',
        'extensions/connect/diagnostics/src/index.ts:1: diagnostics must not import crypto (@keewebx/crypto)',
        'extensions/connect/client/userscript/src/index.ts:1: client-extension must not import connect (@keewebx/connect)'
    ].sort());
});

test('Connect clients share autofill and use narrow SDK entries without loading App or provider code', () => {
    const { errors, checked } = check({
        'extensions/connect/app/mesh/approval.ts': "import '@keewebx/connect-sdk/mesh/provider'",
        'extensions/connect/server/index.ts': "import type { Request } from '@keewebx/connect-sdk/legacy/contract'",
        'extensions/connect/client/src/index.ts': "import '@keewebx/connect-sdk/legacy'; import '../autofill'",
        'extensions/connect/client/mesh/index.ts': "import '@keewebx/connect-sdk/mesh/client'",
        'extensions/connect/client/userscript/src/index.ts': "import '@keewebx/connect-sdk/legacy'; import '../../autofill'",
        'extensions/connect/client/mesh/handoff.ts': '',
        'extensions/connect/client/userscript/mesh/index.ts': "import '../../autofill'; import '../../mesh/handoff'",
        'extensions/connect/client/autofill/index.ts': "export * from './helper'",
        'extensions/connect/client/autofill/helper.ts': '',
        'shared/connect/src/legacy/index.ts': "import 'tweetnacl'",
        'shared/connect/src/mesh/index.ts': "export * from './client'; export * from './provider'",
        'shared/connect/src/mesh/client.ts': "import '@keewebx/crypto'; import '@keewebx/p2p/session'"
    });
    expect(errors).toEqual([]);
    expect(checked).toBe(15);
});

test('Connect rejects cross-client imports, provider access, and App or vault dependencies from clients', () => {
    const client = 'extensions/connect/client/';
    const { errors } = check({
        'extensions/connect/app/ui.ts': '',
        [client + 'src/index.ts']: [
            "import '../../app/ui';", "import '../../../../core/vault/src';",
            "import '@keewebx/connect-sdk/mesh/provider';", "import '@keewebx/connect-sdk/mesh';",
            "import '../../../../shared/connect/src/mesh/client';"
        ].join('\n'),
        [client + 'mesh/index.ts']: "import '@keewebx/connect/server'",
        [client + 'mesh/handoff.ts']: "import './index'",
        [client + 'userscript/src/index.ts']: "import '../../src'",
        [client + 'userscript/mesh/index.ts']: "import '@keewebx/connect-sdk/mesh/client'",
        [client + 'autofill/index.ts']: "import '../userscript/src'"
    });
    expect(errors.sort()).toEqual([
        'src/index.ts:1: Use the public extension package entry point (../../app/ui)',
        'src/index.ts:2: client-extension must not import vault (../../../../core/vault/src)',
        'src/index.ts:3: Connect clients may only import legacy or Mesh client SDK entries (@keewebx/connect-sdk/mesh/provider)',
        'src/index.ts:4: Connect clients may only import legacy or Mesh client SDK entries (@keewebx/connect-sdk/mesh)',
        'src/index.ts:5: Use a public Connect SDK subpath (../../../../shared/connect/src/mesh/client)',
        'mesh/index.ts:1: Only the Connect frontend may import the Connect server (@keewebx/connect/server)',
        'mesh/handoff.ts:1: The Mesh handoff constants must have no dependencies (./index)',
        'userscript/src/index.ts:1: Share code between Connect clients through autofill or the SDK (../../src)',
        'userscript/mesh/index.ts:1: Keep the Mesh userscript and autofill helpers self-contained (@keewebx/connect-sdk/mesh/client)',
        'autofill/index.ts:1: Share code between Connect clients through autofill or the SDK (../userscript/src)'
    ].map(message => client + message).sort());
});

test('shipped Connect entry points stay separate from the local Mesh prototype', () => {
    const { errors } = check({
        'extensions/connect/index.ts': "import './app/mesh/approval'",
        'extensions/connect/app/mesh/approval.ts': '',
        'extensions/connect/client/userscript/src/index.ts': "import '@keewebx/connect-sdk/mesh/client'",
        'extensions/connect/client/mesh/companion.ts': "import '@keewebx/connect-sdk/legacy'"
    });
    expect(errors.sort()).toEqual([
        'extensions/connect/index.ts:1: Keep the Mesh prototype out of the shipped Connect App (./app/mesh/approval)',
        'extensions/connect/client/userscript/src/index.ts:1: Keep legacy and Mesh Connect adapters on their own SDK entries (@keewebx/connect-sdk/mesh/client)',
        'extensions/connect/client/mesh/companion.ts:1: Keep legacy and Mesh Connect adapters on their own SDK entries (@keewebx/connect-sdk/legacy)'
    ].sort());
});

test('Connect protocols stay portable and cannot re-export provider capabilities to clients', () => {
    const { errors } = check({
        'extensions/connect/server/index.ts': "import '@keewebx/connect-sdk/legacy/contract'",
        'shared/connect/src/mesh/client.ts': "import './helper'; import '../legacy'",
        'shared/connect/src/mesh/helper.ts': "export * from './provider'; import '@keewebx/p2p/browser'",
        'shared/connect/src/mesh/provider.ts': "import 'preact'; import '../../../../core/db/lib'; import 'node:fs'"
    });
    expect(errors.sort()).toEqual([
        'extensions/connect/server/index.ts:1: Connect server may only import legacy contract types from the SDK (@keewebx/connect-sdk/legacy/contract)',
        'shared/connect/src/mesh/client.ts:1: Keep legacy and Mesh Connect protocols separate (../legacy)',
        'shared/connect/src/mesh/helper.ts:1: Keep provider exports out of the Connect client dependency tree (./provider)',
        'shared/connect/src/mesh/helper.ts:1: Only KeeWebX Mesh may use the browser transport (@keewebx/p2p/browser)',
        'shared/connect/src/mesh/provider.ts:1: Expected a local or shared import (preact)',
        'shared/connect/src/mesh/provider.ts:1: connect-sdk must not import db (../../../../core/db/lib)',
        'shared/connect/src/mesh/provider.ts:1: Expected a local or shared import (node:fs)'
    ].sort());
});

test('shared services stay independent and Mesh grants cannot enter Sync at runtime', () => {
    const { errors } = check({
        'shared/sync/src/index.ts': [
            "import { type Guard, Permissions } from '@keewebx/mesh';",
            "export * from '@keewebx/mesh';",
            "import('@keewebx/mesh');",
            "import { type Guard } from '@keewebx/mesh';",
            "type Guard = import('@keewebx/mesh').Guard;"
        ].join('\n'),
        'shared/mesh/src/index.ts': "import '@keewebx/sync'",
        'shared/backup/src/index.ts': "import '@keewebx/mesh'",
        'companions/headless/src/index.ts': "import '@keewebx/p2p/browser';\nimport '../../../core/vault/src'"
    });
    expect(errors.sort()).toEqual([
        ...[1, 2, 3].map(line => `shared/sync/src/index.ts:${line}: Sync may only import types from Mesh (@keewebx/mesh)`),
        'shared/mesh/src/index.ts:1: mesh must not import sync (@keewebx/sync)',
        'shared/backup/src/index.ts:1: backup must not import mesh (@keewebx/mesh)',
        'companions/headless/src/index.ts:1: Only KeeWebX Mesh may use the browser transport (@keewebx/p2p/browser)',
        'companions/headless/src/index.ts:2: headless must not import vault (../../../core/vault/src)'
    ].sort());
});

test('bare libraries and nested dependencies cannot impersonate a permitted workspace', () => {
    const { errors } = check({
        'shared/mesh/src/index.ts': "import 'node:fs'",
        'shared/backup/src/index.ts': "import 'unlisted-library'",
        'companions/headless/src/index.ts': "import 'node:path';\nimport 'local-library'",
        'companions/headless/node_modules/local-library/index.ts': ''
    });
    expect(errors.sort()).toEqual([
        'shared/mesh/src/index.ts:1: Expected a local or shared import (node:fs)',
        'shared/backup/src/index.ts:1: Expected a local or shared import (unlisted-library)',
        'companions/headless/src/index.ts:2: Expected a local or shared import (local-library)'
    ].sort());
});

test('private implementations, incorrect hosts and unresolved aliases fail with a location', () => {
    const { errors } = check({
        'core/ui/src/index.ts': [
            "export * from '@keewebx/mesh-extension';", "import '@keewebx/connect/server';",
            "import '@keewebx/themes/private';", "require('vault/extensions/core/connect');",
            "import '../../../extensions/themes/private';"
        ].join('\n'),
        'extensions/themes/private.ts': '',
        'extensions/connect/index.ts': "import './server/internal'",
        'extensions/connect/server/internal.ts': '',
        'extensions/webdav/storage.ts': "import './helper'",
        'extensions/webdav/helper.ts': "import './storage'; import 'app/i18n'"
    });
    expect(errors.sort()).toEqual([
        'core/ui/src/index.ts:1: Use the registered KeeWebX Mesh contribution (@keewebx/mesh-extension)',
        'core/ui/src/index.ts:2: Only the Connect frontend may import the Connect server (@keewebx/connect/server)',
        'core/ui/src/index.ts:3: Unresolved or mismatched workspace import (@keewebx/themes/private)',
        'core/ui/src/index.ts:4: Unresolved internal import (vault/extensions/core/connect)',
        'core/ui/src/index.ts:5: Use the public extension package entry point (../../../extensions/themes/private)',
        'extensions/connect/index.ts:1: Import the Connect server through server/index.ts (./server/internal)',
        'extensions/webdav/helper.ts:1: Vault-side adapters must not import UI (app/i18n)'
    ].sort());
});

test('reject the old tree and obsolete extension roots even when empty of code', () => {
    const old = ['modules', 'core/ui/src/extensions', 'core/vault/src/extensions', 'core/vault/src/comp/device-sync'];
    const { errors } = check(Object.fromEntries(old.map(dir => [dir + '/README.md', ''])));
    expect(errors.sort()).toEqual(old.map(dir => 'Remove obsolete ' + dir).sort());
});

test('reject unowned packages and redirects to private entry points', () => {
    const { errors } = check({
        'extensions/browser-auth/index.ts': '',
        'extensions/connect/package.json': JSON.stringify({
            name: '@keewebx/connect', exports: { '.': './index.ts', './server': './server/private.ts' }
        }),
        'extensions/connect/server/private.ts': ''
    });
    expect(errors.sort()).toEqual([
        '@keewebx/connect/server must export ./server/index.ts',
        'Unregistered workspace extensions/browser-auth'
    ]);
});

test('only the UI host consumes language contributions and packs do not import the vault', () => {
    expect(check({
        'core/ui/src/extension-host/bundled-languages.ts': "import '@keewebx/languages/catalog'",
        'core/ui/src/page.ts': "import '@keewebx/languages'",
        'extensions/languages/catalog.ts': "import '../../core/vault/src/index'"
    }).errors.sort()).toEqual([
        'core/ui/src/page.ts:1: Bind extension UI in extension-host before using it in a page (@keewebx/languages)',
        'extensions/languages/catalog.ts:1: languages must not import vault (../../core/vault/src/index)'
    ]);
});

test('only the Connect owner adapter can consume restricted Mesh membership', () => {
    const { errors } = check({
        'extensions/connect/app/mesh/owner.ts': "import '@keewebx/mesh/connect'; import '@keewebx/mesh'",
        'extensions/connect/client/mesh/companion.ts': "import '@keewebx/mesh/connect'",
        'extensions/connect/server/index.ts': "import '@keewebx/mesh/connect'"
    });
    expect(errors.sort()).toEqual([
        'extensions/connect/app/mesh/owner.ts:1: connect must not import mesh (@keewebx/mesh)',
        'extensions/connect/client/mesh/companion.ts:1: client-extension must not import mesh (@keewebx/mesh/connect)',
        'extensions/connect/server/index.ts:1: connect must not import mesh (@keewebx/mesh/connect)'
    ].sort());
});

test('the Headless relay imports only the restricted Connect forwarding entry point', () => {
    const { errors } = check({
        'companions/headless/src/connect-query.ts': "import '@keewebx/connect-sdk/mesh/headless'; import '@keewebx/connect-sdk/mesh/client'",
        'companions/headless/src/store.ts': "import '@keewebx/connect-sdk/mesh/provider'"
    });
    expect(errors.sort()).toEqual([
        'companions/headless/src/connect-query.ts:1: Headless may only use the sealed Connect query adapter (@keewebx/connect-sdk/mesh/client)',
        'companions/headless/src/store.ts:1: Headless may only use the sealed Connect query adapter (@keewebx/connect-sdk/mesh/provider)'
    ]);
});

test('only the opt-in Connect settings panel can load the Mesh preview', () => {
    const panel = 'extensions/connect/app/connect-settings.tsx';
    const checkPanel = (condition: string) => check({
        [panel]: `const Approval = ${condition} ? require('./mesh/settings').MeshApprovalSettings : undefined;`,
        'extensions/connect/app/mesh/settings.tsx': 'export const MeshApprovalSettings = () => null'
    });
    expect(checkPanel('__KW_CONNECT_MESH_BETA__ && trusted').errors).toEqual([]);
    for (const condition of ['!__KW_CONNECT_MESH_BETA__', '__KW_CONNECT_MESH_BETA__ || true', 'trusted']) {
        expect(checkPanel(condition).errors).toEqual([
            panel + ':1: Keep the Mesh prototype out of the shipped Connect App (./mesh/settings)'
        ]);
    }
});
