declare const __KEEWEBX_HOSTED_APP_UPDATES__: boolean;
declare const __KEEWEBX_TEST_APP_UPDATES__: boolean;

function hostedBuild(): boolean {
    return typeof __KEEWEBX_HOSTED_APP_UPDATES__ !== 'undefined' && __KEEWEBX_HOSTED_APP_UPDATES__;
}

export function isAppUpdateOrigin(origin: string): boolean {
    if (hostedBuild() &&
        (origin === 'https://keewebx.app' || origin === 'https://beta.keewebx.app')) return true;

    // The native worker tests use disposable loopback HTTP and HTTPS servers.
    return typeof __KEEWEBX_TEST_APP_UPDATES__ !== 'undefined' && __KEEWEBX_TEST_APP_UPDATES__ &&
        /^https?:\/\/localhost(?::\d+)?$/.test(origin);
}

// Standalone deployments can refresh their own HTTPS shell. A hosted build
// still runs its updater only on the official origins.
export function isShellRefreshOrigin(origin: string): boolean {
    return isAppUpdateOrigin(origin) || (!hostedBuild() && origin.startsWith('https://'));
}

// A <base> tag must not opt a nested deployment into its parent's worker.
// Only the bundled Classic bookmark has assets one directory above its page.
export function isShellPage(href: string, scope: string): boolean {
    if (!href.startsWith(scope)) return false;
    const path = href.slice(scope.length).split(/[?#]/, 1)[0];
    return !path.includes('/') || path === 'classic/' || path === 'classic/index.html';
}
