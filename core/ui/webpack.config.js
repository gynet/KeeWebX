// @ts-check
// Every app entry loads the same bundle. The old URLs also serve installed apps
// and extensions with an explicitly configured app document.
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const webpack = require('webpack');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const rootDir = __dirname;
const historyPreview = process.env.KEEWEBX_BACKUP_HISTORY_PREVIEW_UNTIL;
const historyPreviewUntil = historyPreview ? Date.parse(historyPreview) : null;
if (historyPreview && !Number.isFinite(historyPreviewUntil)) {
    throw new Error('KEEWEBX_BACKUP_HISTORY_PREVIEW_UNTIL must be a timestamp with a timezone');
}
/** Validate the exact public encoding before inlining anything into the app.
 * @param {unknown} value */
function isPublicRoot(value) {
    if (typeof value !== 'string' || value.length > 250 || !/^[a-zA-Z0-9_-]+$/.test(value)) return false;
    try {
        const key = require('node:crypto').createPublicKey({
            key: Buffer.from(value, 'base64url'), type: 'spki', format: 'der'
        });
        return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
            key.export({ type: 'spki', format: 'der' }).toString('base64url') === value;
    } catch { return false; }
}
/** @param {string} setting */
function trustRoots(setting, fallback = '{}') {
    const keys = JSON.parse(process.env[setting] || fallback);
    if (!keys || Array.isArray(keys) || typeof keys !== 'object' ||
        Object.entries(keys).some(([id, key]) => !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
            !isPublicRoot(key))) {
        throw new Error(setting + ' must contain public P-256 keys in base64url SPKI form');
    }
    return keys;
}
const themeDirectoryKeys = trustRoots('KEEWEBX_THEME_DIRECTORY_KEYS');
// Standard builds can serve the same reviewed, signed files as the Web
// archive. A hosted/custom build with explicit roots stages its own catalog.
const releaseDir = path.resolve(rootDir, '../../docs/releases/v' + require('./package.json').version);
const useSnapshot = process.env.KEEWEBX_OFFICIAL_PACK_KEYS === undefined &&
    fs.existsSync(path.join(releaseDir, 'catalog.json'));
const officialPackKeys = trustRoots('KEEWEBX_OFFICIAL_PACK_KEYS',
    useSnapshot ? fs.readFileSync(path.join(releaseDir, 'trusted-keys.json'), 'utf8') : '{}');
function downloadablePacks() {
    if (!useSnapshot) return [];
    const { releasePacks } = require('../../scripts/official-release-packs.cjs');
    return [
        { from: path.join(releaseDir, 'catalog.json'), to: 'official-packs/catalog.json' },
        ...releasePacks(releaseDir).map(({ path: from, bytes }) => {
            const hash = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
            return { from, to: 'official-packs/packages/' + hash + '.kwx.json' };
        })
    ];
}
const browserConnections = process.env.KEEWEBX_NEW_EXTENSION !== '0';
const connectMeshBeta = browserConnections && process.env.KEEWEBX_DEVICE_SYNC !== '0' &&
    process.env.KEEWEBX_CONNECT_MESH_BETA === '1';
const offlineEnabled = !process.env.KEEWEBX_STORAGE_NAMESPACE;
const bridgeDir = path.resolve(rootDir, '../../extensions/connect/bridge');
const vaultDir = path.join(rootDir, '../vault');
const pkg = require('./package.json');
const extraSource = process.env.KEEWEBX_EXTRA_SOURCE_DIR;
const connectInstaller = fs.readFileSync(path.join(rootDir, '../../extensions/connect/client/userscript/keewebx-connect.user.js'), 'utf8');
const connectInstallerVersion = /^\/\/ @version\s+(\d+\.\d+\.\d+)$/m.exec(connectInstaller)?.[1];
if (!connectInstallerVersion) throw new Error('The Connect userscript is missing its version');
const gitSha = process.env.GITHUB_SHA || process.env.GIT_SHA || (() => {
    try { return execSync('git rev-parse HEAD', { cwd: rootDir }).toString().trim(); }
    catch { return 'unknown'; }
})();
const buildTime = new Date().toISOString();

/** Standalone assets, never part of the app entry or offline shell.
 * @param {import("webpack").Compilation} compilation */
function emitConnectMeshBeta(compilation) {
    const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'keewebx-connect-beta-'));
    try {
        require('node:child_process').execFileSync('bun', ['scripts/connect-beta/build.ts', temp], {
            cwd: path.resolve(rootDir, '../..')
        });
        require('node:child_process').execFileSync('bun', ['scripts/connect-sites/build.ts', path.join(temp, 'sites')], {
            cwd: path.resolve(rootDir, '../..')
        });
        const installers = fs.readdirSync(temp).filter(name =>
            /^keewebx-connect-mesh-\d+\.\d+\.\d+-beta\.\d+\.user\.js$/.test(name));
        if (installers.length !== 1) throw new Error('Expected a single Connect Mesh Beta installer');
        // Preserve the inline CSP hashes and the userscript metadata byte for byte.
        for (const [file, asset] of [
            ['connect/demo.html', 'connect/demo.html'],
            ['sites/fill.html', 'connect/fill.html'],
            ['sites/keewebx-connect-sites.user.js', 'connect/keewebx-connect-sites.user.js'],
            [installers[0], 'connect/keewebx-connect-mesh.user.js']
        ]) {
            const bytes = fs.readFileSync(path.join(temp, file));
            compilation.emitAsset(asset, new webpack.sources.RawSource(bytes), { minimized: true });
        }
        // Static assets require an HTTP header for the frame policy.
        if (!compilation.getAsset('_headers')) {
            compilation.emitAsset('_headers', new webpack.sources.RawSource(`/connect/demo.html
  Cache-Control: no-store, no-transform
  Content-Security-Policy: frame-ancestors 'none'
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
/connect/keewebx-connect-mesh.user.js
  Cache-Control: no-store, no-transform
  X-Content-Type-Options: nosniff
/connect/fill.html
  Cache-Control: no-store, no-transform
  Content-Security-Policy: frame-ancestors 'none'
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
/connect/keewebx-connect-sites.user.js
  Cache-Control: no-store, no-transform
  X-Content-Type-Options: nosniff
`));
        }
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
}

/**
 * @param {unknown} env
 * @param {{ mode?: import("webpack").Configuration["mode"] }} argv
 * @returns {import("webpack").Configuration}
 */
module.exports = (env, argv) => {
    const mode = argv.mode || 'development';
    const devMode = mode === 'development';
    return {
        mode,
        entry: { next: path.join(rootDir, 'src/index.tsx'),
            ...(offlineEnabled ? { 'service-worker': path.join(rootDir, 'sw/service-worker.ts') } : {}),
            'connect-port/relay': path.join(bridgeDir, 'relay.js'),
            'connect-port/worker': path.join(bridgeDir, 'worker.js') },
        output: {
            path: path.resolve(rootDir, '../../dist'),
            publicPath: '',
            chunkFilename: 'js/[name].js',
            filename: ({ chunk }) => chunk?.name === 'service-worker' || chunk?.name?.startsWith('connect-port/') ? '[name].js' : 'js/[name].js',
            clean: true
        },
        target: 'web',
        // Workers in the offline shell must not depend on uncached vendor chunks.
        optimization: {
            splitChunks: { chunks: chunk => !chunk.canBeInitial() && chunk.name !== 'mesh-qr' }
        },
        devServer: {
            host: '127.0.0.1',
            port: Number(process.env.PORT || 8085),
            static: { directory: path.resolve(rootDir, '../../dist') },
            open: false,
            historyApiFallback: false
        },
        performance: { hints: false },
        resolve: {
            extensions: ['.tsx', '.ts', '.js', '.json'],
            extensionAlias: { '.js': ['.js', '.ts'] },
            // This package's own folders first, then the vault package.
            modules: [
                ...(extraSource ? [path.resolve(extraSource)] : []),
                path.join(rootDir, 'src'),
                path.join(rootDir, '../vault/src'),
                path.join(rootDir, 'node_modules'),
                path.join(rootDir, '../../node_modules'),
                'node_modules'
            ],
            alias: {
                app: path.join(rootDir, 'src'),
                'vault/extension-host': path.join(vaultDir, 'src/extension-host'),
                'ui-kit': path.join(rootDir, '../ui-kit/src'),
                'extension-contract': path.join(rootDir, '../extension-contract/src'),
                boot: path.join(rootDir, '../vault/src/boot.ts'),
                'demo.kdbx': path.join(vaultDir, 'resources/Demo.kdbx'),
                'public-key.pem': path.join(vaultDir, 'resources/public-key.pem'),
                'public-key-new.pem': path.join(vaultDir, 'resources/public-key-new.pem'),
                argon2: 'hash-wasm/dist/argon2.umd.min.js'
            },
            fallback: { crypto: false, fs: false, path: false, process: false, Buffer: false }
        },
        module: {
            rules: [
                {
                    test: /\.tsx?$/,
                    exclude: /node_modules/,
                    use: {
                        loader: 'ts-loader',
                        options: {
                            transpileOnly: true,
                            configFile: path.join(rootDir, 'tsconfig.json'),
                            compilerOptions: { noEmit: false }
                        }
                    }
                },
                {
                    test: /runtime-info\.[jt]s$/,
                    loader: 'string-replace-loader',
                    options: {
                        multiple: [
                            { search: /@@VERSION/g, replace: pkg.version },
                            { search: /@@BETA/g, replace: '' },
                            { search: /@@DATE/g, replace: new Date().toISOString().replace(/T.*/, '') },
                            { search: /@@COMMIT/g, replace: gitSha.slice(0, 7) },
                            { search: /@@DEVMODE/g, replace: devMode ? '1' : '' },
                            { search: /@@APPLE_TEAM_ID/g, replace: '' }
                        ]
                    }
                },
                { test: /\.css$/, use: [MiniCssExtractPlugin.loader, 'css-loader'] },
                {
                    test: /\.svg$/,
                    include: /[\\/]@phosphor-icons[\\/]core[\\/]assets[\\/]/,
                    type: 'asset/source'
                },
                { test: /argon2\.umd\.min\.js$/, loader: 'raw-loader' },
                { test: /\.pem$/, loader: 'raw-loader' },
                { test: /\.kdbx$/, loader: 'base64-loader' }
            ]
        },
        plugins: [
            new webpack.DefinePlugin({
                __KW_STORAGE_NAMESPACE__: JSON.stringify(process.env.KEEWEBX_STORAGE_NAMESPACE || ''),
                __KW_NEW_EXTENSION__: browserConnections,
                __KW_CONNECT_MESH_BETA__: connectMeshBeta,
                __KW_DEVICE_SYNC__: process.env.KEEWEBX_DEVICE_SYNC !== '0',
                __KW_BACKUP_HISTORY_PREVIEW__: process.env.KEEWEBX_BACKUP_HISTORY_PREVIEW === '1' || !!historyPreview,
                __KW_BACKUP_HISTORY_PREVIEW_UNTIL__: JSON.stringify(historyPreviewUntil),
                __KW_THEME_PACK_IMPORT__: process.env.KEEWEBX_THEME_PACK_IMPORT === '1',
                __KW_THEME_DIRECTORY_KEYS__: JSON.stringify(themeDirectoryKeys),
                __KW_OFFICIAL_PACK_KEYS__: JSON.stringify(officialPackKeys),
                __KEEWEBX_CONNECT_INSTALLER_VERSION__: JSON.stringify(connectInstallerVersion),
                __KEEWEBX_HOSTED_APP_UPDATES__: process.env.KEEWEBX_HOSTED_APP_UPDATES === '1',
                __KEEWEBX_TEST_APP_UPDATES__: process.env.KEEWEBX_TEST_APP_UPDATES === '1',
                __KEEWEBX_BUILD_SHA__: JSON.stringify(gitSha),
                __KEEWEBX_BUILD_SHA_SHORT__: JSON.stringify(gitSha.slice(0, 7)),
                __KEEWEBX_BUILD_TIME__: JSON.stringify(buildTime)
            }),
            // A successful HTTP response can still contain last release's bytes
            // during a rollout. Pin executable shell assets after minimization.
            { apply(compiler) {
                if (!offlineEnabled) return;
                compiler.hooks.thisCompilation.tap('ShellIntegrity', compilation => {
                    compilation.hooks.processAssets.tap({ name: 'ShellIntegrity',
                        stage: webpack.Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE }, () => {
                        // Test fixtures can replace the app entries with a standalone page.
                        // Only a build that includes the worker has a shell to pin.
                        if (!compilation.entrypoints.has('service-worker')) return;
                        const files = ['js/next.js', 'css/next.css'];
                        if (process.env.KEEWEBX_DEVICE_SYNC !== '0') files.push('js/mesh-qr.js');
                        const integrity = Object.fromEntries(files.map(file => {
                            const bytes = compilation.getAsset(file)?.source.buffer();
                            if (!bytes) throw new Error(`Missing offline asset: ${file}`);
                            return [file, 'sha256-' + require('node:crypto').createHash('sha256').update(bytes).digest('base64')];
                        }));
                        compilation.updateAsset('service-worker.js', source => new webpack.sources.ConcatSource(
                            `const __KEEWEBX_SHELL_INTEGRITY__=${JSON.stringify(integrity)};\n`, source));
                    });
                });
            } },
            new MiniCssExtractPlugin({ filename: 'css/[name].css' }),
            ...['index.html', 'next.html', 'classic.html', 'classic/index.html'].map(filename => new HtmlWebpackPlugin({
                template: path.join(rootDir, 'src/next.html'),
                templateParameters: {
                    offlineEnabled, browserConnections,
                    themeColor: require('./assets/manifest/manifest.json').theme_color,
                    localHtmlPolicy: fs.readFileSync(path.join(vaultDir, 'resources/local-html-policy.js'), 'utf8'),
                    manifest: filename === 'next.html' ? 'manifest-new.json' : 'manifest.json',
                    nested: filename === 'classic/index.html'
                },
                filename,
                chunks: ['next'],
                inject: 'body',
                publicPath: ''
            })),
            new CopyWebpackPlugin({ patterns: [
                ...downloadablePacks(),
                { from: path.join(rootDir, 'assets/icons'), to: 'icons' },
                { from: path.join(rootDir, 'assets/manifest/browserconfig.xml'), to: 'browserconfig.xml' },
                ...(offlineEnabled ? [
                    { from: path.join(rootDir, 'assets/manifest/manifest.json'), to: 'manifest.json' },
                    { from: path.join(rootDir, 'assets/manifest/manifest.json'), to: 'manifest-new.json',
                        transform: (/** @type {Buffer} */ content) => JSON.stringify({ ...JSON.parse(content.toString()), id: './next.html', start_url: './next.html' }) }
                ] : []),
                { from: path.join(rootDir, '../../LICENSE'), to: 'LICENSE', toType: 'file' },
                { from: path.join(rootDir, '../../THIRD-PARTY-LICENSES.md'), to: 'THIRD-PARTY-LICENSES.md' }
            ] }),
            new HtmlWebpackPlugin({
                template: path.join(bridgeDir, 'connect.html'),
                filename: 'connect.html',
                inject: false,
                chunks: []
            }),
            new HtmlWebpackPlugin({ template: path.join(bridgeDir, 'relay.html'), filename: 'connect-port/relay.html', inject: false, chunks: [] }),
            { apply(compiler) {
                compiler.hooks.thisCompilation.tap('ConnectInstaller', compilation => {
                    compilation.hooks.processAssets.tap({ name: 'ConnectInstaller', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
                        compilation.emitAsset('connect-port/keewebx-connect.user.js', new webpack.sources.RawSource(connectInstaller), { minimized: true });
                        if (connectMeshBeta) emitConnectMeshBeta(compilation);
                    });
                });
            } },
        ],
        externals: { xmldom: 'null', '@xmldom/xmldom': 'null', crypto: 'null', fs: 'null', path: 'null' },
        devtool: devMode ? 'source-map' : undefined
    };
};
