import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../core/ui/package.json', import.meta.url));
const ts: typeof import('../core/ui/node_modules/typescript') = require('typescript');
type Node = import('../core/ui/node_modules/typescript').Node;
type CompilerOptions = import('../core/ui/node_modules/typescript').CompilerOptions;

type Role = 'ui' | 'contract' | 'storage' | 'sync' | 'server';
const packages = [
    { name: 'ui', dir: 'core/ui' },
    { name: 'vault', dir: 'core/vault' },
    { name: 'ui-kit', dir: 'core/ui-kit' },
    { name: 'sdk', dir: 'core/extension-sdk' },
    { name: 'extension-contract', dir: 'core/extension-contract' },
    { name: 'db', dir: 'core/db' },
    { name: 'crypto', dir: 'shared/crypto' },
    { name: 'p2p', dir: 'shared/p2p' },
    { name: 'connect-sdk', dir: 'shared/connect' },
    { name: 'sync', dir: 'shared/sync' },
    { name: 'mesh', dir: 'shared/mesh' },
    { name: 'backup', dir: 'shared/backup' },
    { name: 'headless', dir: 'companions/headless' },
    { name: 'mesh-extension', dir: 'extensions/keewebx-mesh', entries: { '.': 'sync' } },
    { name: 'backup-history', dir: 'extensions/keewebx-mesh/backup', entries: { '.': 'ui', './storage': 'storage' } },
    { name: 'connect', dir: 'extensions/connect', entries: { '.': 'ui', './server': 'server' } },
    { name: 'client-extension', dir: 'extensions/connect/client' },
    { name: 'diagnostics', dir: 'extensions/connect/diagnostics' },
    { name: 'linked-local-file', dir: 'extensions/linked-local-file',
        entries: { '.': 'ui', './contract': 'contract', './storage': 'storage' } },
    { name: 'languages', dir: 'extensions/languages', entries: { '.': 'ui', './catalog': 'ui' } },
    { name: 'themes', dir: 'extensions/themes', entries: { '.': 'ui' } },
    { name: 'webdav', dir: 'extensions/webdav',
        entries: { '.': 'ui', './address': 'contract', './errors': 'contract', './storage': 'storage' } },
    { name: 'browser-auth', dir: 'extensions/webdav/browser-auth', entries: { '.': 'contract' } }
] as const;
type Name = typeof packages[number]['name'];
interface Workspace {
    name: Name;
    dir: string;
    entries?: Readonly<Record<string, Role>>;
}

// Match the most specific workspace first. A nested package never inherits
// privileges from its parent, even when reached by a relative path.
const workspaces: readonly Workspace[] = [...packages].sort((a, b) => b.dir.length - a.dir.length);
function owner(file: string) {
    // A locally installed dependency is external even when its files live
    // under a workspace. Workspace symlinks have already been canonicalized.
    if (file.split('/').includes('node_modules')) return;
    return workspaces.find(pkg => file === pkg.dir || file.startsWith(pkg.dir + '/'));
}

// Self imports and the public extension surfaces are checked separately.
const allowed: Record<Name, readonly Name[]> = {
    crypto: [], p2p: ['crypto'], sync: ['p2p', 'crypto'], mesh: ['crypto'], backup: ['crypto'],
    headless: ['crypto', 'p2p', 'sync', 'mesh', 'backup'],
    ui: ['vault', 'ui-kit', 'db', 'crypto', 'extension-contract'],
    vault: ['db', 'crypto'],
    'ui-kit': [], db: [], 'extension-contract': [], sdk: ['extension-contract'],
    'connect-sdk': ['crypto', 'p2p'],
    'client-extension': ['ui-kit', 'diagnostics', 'extension-contract', 'connect-sdk'],
    diagnostics: [],
    connect: ['ui', 'vault', 'ui-kit', 'db', 'connect-sdk'],
    'mesh-extension': ['ui', 'vault', 'ui-kit', 'crypto', 'p2p', 'sync', 'mesh'],
    'backup-history': ['ui', 'vault', 'ui-kit', 'db', 'backup'],
    'browser-auth': ['vault'],
    'linked-local-file': ['ui', 'vault', 'db'],
    webdav: ['ui', 'vault', 'ui-kit', 'db'],
    languages: ['ui', 'ui-kit', 'extension-contract'],
    themes: ['ui', 'vault', 'ui-kit', 'extension-contract']
};

const appHelpers = new Set([
    'app-preferences', 'compare-backups', 'confirm-database-password', 'database-details', 'database-file-accept',
    'extension-host/panel-contribution', 'extension-host/sync-contribution', 'extension-host/sync-history', 'extension-host/vault-sync',
    'extension-host/library-contribution', 'extension-host/storage-contribution', 'extension-host/dependency-contract',
    'extension-host/notification-control', 'extension-host/notifications',
    'i18n', 'pending-drafts', 'pending-operations', 'prompt-dialog', 'provider-preferences',
    'vault-conflicts', 'vault-location', 'vault-sync-host', 'version-history'
]);
const internalAliases = new Set([
    'app', 'boot', 'collections', 'comp', 'const', 'framework', 'hbs-helpers', 'hooks', 'locales',
    'models', 'presenters', 'storage', 'templates', 'util', 'views', 'extension-host',
    'core', 'shared', 'extensions', 'companions', 'modules', ...packages.map(pkg => pkg.name)
]);
const syncHost = 'core/ui/src/extension-host/vault-sync.ts';
const server = 'extensions/connect/server/';
const meshApp = 'extensions/connect/app/mesh/';
const client = 'extensions/connect/client/';
const autofill = client + 'autofill/';
const meshClient = client + 'mesh/';
const meshScript = client + 'userscript/mesh/';
const handoff = meshClient + 'handoff.ts';
const clientSources = [client + 'src/', meshClient, client + 'userscript/src/', meshScript, autofill];
const sdk = 'shared/connect/src/';
const legacy = sdk + 'legacy/';
const providerExports = new Set([sdk + 'index.ts', sdk + 'mesh/index.ts', sdk + 'mesh/provider.ts',
    sdk + 'mesh/query-provider.ts', sdk + 'mesh/lookup-provider.ts']);
const clientSdk = new Map([
    ['@keewebx/connect-sdk/legacy', legacy + 'index.ts'],
    ['@keewebx/connect-sdk/legacy/contract', legacy + 'contract.ts'],
    ['@keewebx/connect-sdk/mesh/client', sdk + 'mesh/client.ts'],
    ['@keewebx/connect-sdk/mesh/discovery', sdk + 'mesh/discovery.ts'],
    ['@keewebx/connect-sdk/mesh/query', sdk + 'mesh/lookup-client.ts']
]);
const transport = 'shared/p2p/src/browser/';
const ignored = new Set(['node_modules', 'tests', 'test', '__tests__']);
const code = /\.[cm]?[jt]sx?$/;
const posix = (file: string) => file.split(path.sep).join('/');

interface Entry { key: string; request: string; role: Role }
const entries = new Map<string, Entry>();
for (const pkg of workspaces) {
    for (const [key, role] of Object.entries(pkg.entries ?? {})) {
        const subpath = key.slice(1);
        const file = pkg.dir + subpath + (!subpath || role === 'server' ? '/index.ts' : '.ts');
        entries.set(file, { key, role, request: '@keewebx/' + pkg.name + subpath });
    }
}

function checkLayout(root: string, errors: string[]) {
    for (const old of ['modules', 'core/ui/src/extensions', 'core/vault/src/extensions',
        'core/vault/src/comp/device-sync', 'extensions/package.json']) {
        if (existsSync(path.join(root, old))) errors.push(`Remove obsolete ${old}`);
    }
    for (const host of [syncHost, 'core/vault/src/extension-host/registry.ts', 'core/vault/src/extension-host/storage.ts']) {
        if (!existsSync(path.join(root, host))) errors.push(`Missing ${host}`);
    }
    for (const group of ['core', 'shared', 'extensions', 'companions']) {
        const dir = path.join(root, group);
        if (!existsSync(dir)) continue;
        for (const child of readdirSync(dir, { withFileTypes: true })) {
            if (child.isDirectory() && !ignored.has(child.name) && !owner(group + '/' + child.name)) {
                errors.push(`Unregistered workspace ${group}/${child.name}`);
            }
        }
    }
    for (const pkg of workspaces) {
        const manifest = pkg.dir + '/package.json';
        if (pkg.entries && existsSync(path.join(root, pkg.dir, 'src'))) errors.push(`Unexpected ${pkg.dir}/src`);
        if (!existsSync(path.join(root, manifest))) {
            errors.push(`Missing ${manifest}`);
            continue;
        }
        const data = JSON.parse(readFileSync(path.join(root, manifest), 'utf8'));
        if (data.name !== '@keewebx/' + pkg.name) errors.push(`Expected @keewebx/${pkg.name} in ${manifest}`);
        for (const [file, entry] of entries) {
            if (owner(file) !== pkg) continue;
            const target = '.' + file.slice(pkg.dir.length);
            if (data.exports?.[entry.key] !== target || !existsSync(path.join(root, file))) {
                errors.push(`${entry.request} must export ${target}`);
            }
        }
    }
}

function files(root: string, directory: string): string[] {
    return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
        const file = directory + '/' + entry.name;
        if (entry.isDirectory()) {
            if (ignored.has(entry.name) || workspaces.some(pkg => pkg.dir === file)) return [];
            return files(root, file);
        }
        return code.test(file) && !/\.(test|spec)\.[^.]+$/.test(file) ? [file] : [];
    });
}

function moduleExpression(node: Node): Node | undefined {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        return node.moduleReference.expression;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0];
}

function typeOnly(node: Node): boolean {
    if (ts.isImportTypeNode(node)) return true;
    if (ts.isImportEqualsDeclaration(node)) return node.isTypeOnly;
    if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        if (!clause || (clause.name && !clause.isTypeOnly)) return false;
        const bindings = clause.namedBindings;
        return clause.isTypeOnly || !!(bindings && ts.isNamedImports(bindings) && bindings.elements.length &&
            bindings.elements.every(binding => binding.isTypeOnly));
    }
    if (ts.isExportDeclaration(node)) {
        const bindings = node.exportClause;
        return node.isTypeOnly || !!(bindings && ts.isNamedExports(bindings) && bindings.elements.length &&
            bindings.elements.every(binding => binding.isTypeOnly));
    }
    return false;
}

function requiresConnectBeta(condition: Node): boolean {
    if (ts.isIdentifier(condition)) return condition.text === '__KW_CONNECT_MESH_BETA__';
    if (ts.isParenthesizedExpression(condition)) return requiresConnectBeta(condition.expression);
    return ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        (requiresConnectBeta(condition.left) || requiresConnectBeta(condition.right));
}

function isBetaPanelImport(node: Node) {
    if (typeOnly(node)) return true;
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.parent)) return false;
    const branch = node.parent.parent;
    return ts.isConditionalExpression(branch) && branch.whenTrue === node.parent &&
        requiresConnectBeta(branch.condition);
}

function boundaryError(source: Workspace, from: string, target: Workspace, to: string, request: string, node: Node) {
    if (to === transport + 'headless.d.ts' || to === transport + 'headless.ts') {
        if (source.name === 'headless' && request === '@keewebx/p2p/headless') return;
        return 'Only the headless companion may use the native transport';
    }
    if (from === meshApp + 'scan.tsx' && target.name === 'p2p' &&
        request === '@keewebx/p2p/camera' && to === transport + 'camera.ts') return;
    if (to.startsWith(transport) && source.name !== 'mesh-extension' && !from.startsWith(transport)) {
        return 'Only KeeWebX Mesh may use the browser transport';
    }
    if (source === target) {
        if (to.startsWith(meshApp) && !from.startsWith(meshApp)) {
            if (from === 'extensions/connect/app/connect-settings.tsx' && to === meshApp + 'settings.tsx' &&
                request === './mesh/settings' && isBetaPanelImport(node)) return;
            return 'Keep the Mesh prototype out of the shipped Connect App';
        }
        if (source.name === 'client-extension') {
            const surface = clientSources.find(dir => from.startsWith(dir));
            // The lab script shares the message names, never a trusted client session.
            if (surface === meshScript && to === handoff) return;
            // One userscript entry selects an adapter, never a provider or a vault.
            if (from === client + 'userscript/src/simple-connect.ts' &&
                (to === meshScript + 'sites.ts' || to === meshScript + 'reminder-port.ts')) return;
            if (!to.startsWith(autofill) && !(surface && to.startsWith(surface))) {
                return 'Share code between Connect clients through autofill or the SDK';
            }
        }
        if (source.name === 'connect-sdk') {
            if (from.startsWith(legacy) !== to.startsWith(legacy)) return 'Keep legacy and Mesh Connect protocols separate';
            if (providerExports.has(to) && !providerExports.has(from)) {
                return 'Keep provider exports out of the Connect client dependency tree';
            }
        }
        if (from.startsWith(server) && !to.startsWith(server)) return 'Connect server must not import the frontend';
        if (to.startsWith(server) && !from.startsWith(server) && to !== server + 'index.ts') {
            return 'Import the Connect server through server/index.ts';
        }
        return;
    }
    if (target.name === 'connect-sdk') {
        if (source.name === 'headless') {
            if (from === 'companions/headless/src/connect-query.ts' && request === '@keewebx/connect-sdk/mesh/headless' &&
                to === sdk + 'mesh/headless.ts') return;
            return 'Headless may only use the sealed Connect query adapter';
        }
        if (!request.startsWith('@keewebx/connect-sdk/')) return 'Use a public Connect SDK subpath';
        if (source.name === 'client-extension' && clientSdk.get(request) !== to) {
            return 'Connect clients may only import legacy or Mesh client SDK entries';
        }
        if (from.startsWith(server) && (request !== '@keewebx/connect-sdk/legacy/contract' || !typeOnly(node))) {
            return 'Connect server may only import legacy contract types from the SDK';
        }
        if ((from.startsWith(meshApp) || from.startsWith(meshClient)) !== to.startsWith(sdk + 'mesh/')) {
            return 'Keep legacy and Mesh Connect adapters on their own SDK entries';
        }
    }
    if (target.entries) {
        const entry = entries.get(to);
        if (!entry || request !== entry.request) return 'Use the public extension package entry point';
        if (entry.role === 'server') return 'Only the Connect frontend may import the Connect server';
        if (entry.role === 'sync' && from !== syncHost) return 'Use the registered KeeWebX Mesh contribution';
        if (source.name === 'ui') {
            if (from.startsWith('core/ui/src/') && !from.startsWith('core/ui/src/extension-host/') &&
                entry.role !== 'contract' && entry.role !== 'storage') {
                return 'Bind extension UI in extension-host before using it in a page';
            }
            return;
        }
        if (source.name === 'vault' && (entry.role === 'storage' || entry.role === 'contract')) return;
        if (source.entries && entry.role === 'contract') return;
    }
    if (from === meshApp + 'owner.ts' && target.name === 'mesh' &&
        request === '@keewebx/mesh/connect' && to === 'shared/mesh/src/connect.ts') return;
    if (from === meshApp + 'scan.tsx' && target.name === 'p2p' &&
        request === '@keewebx/p2p/qr-encode' && to === 'shared/p2p/src/qr-encode.ts') return;
    if (source.name === 'sync' && target.name === 'mesh') {
        if (typeOnly(node)) return;
        return 'Sync may only import types from Mesh';
    }
    if (!allowed[source.name].includes(target.name)) return `${source.name} must not import ${target.name}`;
    if (source.entries && target.name === 'ui') {
        const helper = to.slice('core/ui/src/'.length).replace(/\.tsx?$/, '');
        if (!typeOnly(node) && (helper === 'extension-host/library-contribution' ||
            helper === 'extension-host/storage-contribution' || helper === 'extension-host/dependency-contract')) {
            return 'Import this host contract as a type';
        }
        if (!appHelpers.has(helper) || request !== 'app/' + helper) return 'Use an approved app/* helper';
    }
}

function compilerOptions(directory: string): CompilerOptions {
    const configPath = path.join(directory, 'tsconfig.json');
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, directory, undefined, configPath);
    if (parsed.errors.length) throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0].messageText, '\n'));
    return parsed.options;
}

function resolver(root: string, options: CompilerOptions) {
    const cache = ts.createModuleResolutionCache(root, file => file, options);
    return (file: string, request: string) => {
        const resolved = ts.resolveModuleName(request, file, options, ts.sys, cache).resolvedModule;
        let filename = resolved?.resolvedFileName;
        // Webpack resolves assets outside TypeScript, and the db bundle may not exist yet.
        if (!filename && request === 'kdbxweb') return 'core/db';
        if (!filename && request.startsWith('.')) filename = path.resolve(path.dirname(file), request);
        if (!filename && request.startsWith('ui-kit/')) filename = path.join(root, 'core/ui-kit/src', request.slice('ui-kit/'.length));
        if (!filename || !statSync(filename, { throwIfNoEntry: false })?.isFile()) return '';
        return posix(path.relative(root, realpathSync(filename)));
    };
}

export function checkBoundaries(directory: string) {
    const root = realpathSync(directory);
    const errors: string[] = [];
    let checked = 0;
    checkLayout(root, errors);
    if (errors.length) return { errors, checked };

    // Trace internal helpers from vault-facing entry points, including cycles.
    const adapters = new Set<string>();
    const dependencies = new Map<string, string[]>();
    const uiImports = new Map<string, string>();
    for (const [file, entry] of entries) {
        if (['contract', 'storage', 'server'].includes(entry.role)) adapters.add(file);
    }
    const resolveExtension = resolver(root, compilerOptions(path.join(root, 'extensions')));

    function scan(source: Workspace, dir: string, base = source.entries ? dir : dir + (source.name === 'db' ? '/lib' : '/src')) {
        const resolve = source.entries ? resolveExtension : resolver(root,
            source.name === 'ui-kit' || source.name === 'diagnostics' || source.name === 'connect-sdk'
                ? { moduleResolution: ts.ModuleResolutionKind.Bundler }
                : compilerOptions(path.join(root, dir)));
        for (const from of files(root, base)) {
            if (from.startsWith(server)) adapters.add(from);
            const file = path.join(root, from);
            const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
            function inspect(node: Node, expression: Node) {
                const location = `${from}:${ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1}`;
                if (!ts.isStringLiteralLike(expression)) {
                    // The SDK CLI loads an author-supplied extension from a file URL.
                    if (from !== 'core/extension-sdk/src/cli.ts') errors.push(`${location}: Expected a literal module name`);
                    return;
                }
                checked++;
                const specifier = expression.text;
                const request = specifier.slice(specifier.lastIndexOf('!') + 1).split('?')[0];
                const fail = (reason: string) => errors.push(`${location}: ${reason} (${specifier})`);
                if (from === handoff) return fail('The Mesh handoff constants must have no dependencies');
                const isolatedClient = from.startsWith(autofill) || from.startsWith(meshScript);
                if (isBuiltin(request) || request.startsWith('bun:')) {
                    if (isolatedClient || ['mesh', 'backup', 'connect-sdk'].includes(source.name)) {
                        return fail('Expected a local or shared import');
                    }
                    return;
                }
                const to = resolve(file, request);
                const target = owner(to);
                // Only the import-free, allowlisted Web Push URL validator is shared.
                if (from === meshScript + 'reminder-port.ts' && to === 'shared/mesh/src/push-endpoint.ts') return;
                if (isolatedClient && source !== target) return fail('Keep the Mesh userscript and autofill helpers self-contained');
                if (request.startsWith('@keewebx/') && request.split('/')[1] !== target?.name) {
                    return fail('Unresolved or mismatched workspace import');
                }
                if (!target && (internalAliases.has(request.split('/')[0]) || (request.startsWith('.') && !to))) {
                    return fail('Unresolved internal import');
                }
                if (!target && ['headless', 'mesh', 'backup', 'connect-sdk'].includes(source.name) &&
                    !((from.startsWith(legacy) || from === sdk + 'mesh/live-box.ts') && request === 'tweetnacl')) {
                    return fail('Expected a local or shared import');
                }
                if (target) {
                    const error = boundaryError(source, from, target, to, request, node);
                    if (error) return fail(error);
                }
                if (source.entries) {
                    if (target?.entries) {
                        const edges = dependencies.get(from) ?? [];
                        edges.push(to);
                        dependencies.set(from, edges);
                    }
                    if (target?.name === 'ui' || target?.name === 'ui-kit' || /^preact(?:\/|$)/.test(request) || /\.(?:tsx|css)$/.test(to)) {
                        uiImports.set(from, `${location}: Vault-side adapters must not import UI (${specifier})`);
                    }
                }
            }
            function visit(node: Node) {
                const expression = moduleExpression(node);
                if (expression) inspect(node, expression);
                ts.forEachChild(node, visit);
            }
            visit(ast);
        }
    }

    for (const pkg of workspaces) {
        if (pkg.name !== 'client-extension') {
            scan(pkg, pkg.dir);
            continue;
        }
        for (const source of clientSources) {
            const base = source.slice(0, -1);
            if (existsSync(path.join(root, base))) {
                scan(pkg, source.startsWith(client + 'userscript/') ? pkg.dir + '/userscript' : pkg.dir, base);
            }
        }
    }
    for (const file of adapters) {
        const error = uiImports.get(file);
        if (error) errors.push(error);
        for (const dependency of dependencies.get(file) ?? []) adapters.add(dependency);
    }
    return { errors, checked };
}

if (import.meta.main) {
    const { errors, checked } = checkBoundaries(fileURLToPath(new URL('../', import.meta.url)));
    for (const error of errors) console.error(error);
    if (errors.length) process.exit(1);
    console.log(`Package boundaries passed (${checked} imports checked).`);
}
