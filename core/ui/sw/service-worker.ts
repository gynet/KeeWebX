import { activate, cachePage, handleFetch, install, ShellDeps } from './shell-cache';
import { isShellPage, isShellRefreshOrigin } from '../../vault/src/comp/browser/app-update-origin';

declare const self: ServiceWorkerGlobalScope;
declare const __KEEWEBX_BUILD_SHA_SHORT__: string;
declare const __KEEWEBX_SHELL_INTEGRITY__: Readonly<Record<string, string>>;

// Each build gets its own cache; the old one is removed once the new
// worker takes over.
declare const __KEEWEBX_BUILD_TIME__: string;

const VERSION = __KEEWEBX_BUILD_SHA_SHORT__ + ':' + __KEEWEBX_BUILD_TIME__;

function deps(): ShellDeps {
    return {
        caches: self.caches,
        fetch: (input, init) => self.fetch(input, init),
        scope: self.registration.scope,
        integrity: __KEEWEBX_SHELL_INTEGRITY__
    };
}

self.addEventListener('install', (event) => {
    event.waitUntil(install(deps(), VERSION).then(async replacesClassic => {
        // The retired shell can keep loading itself on navigation while an
        // old vault tab is open. Replace it after precaching without reloading tabs.
        if (replacesClassic) await self.skipWaiting();
    }));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(activate(deps(), VERSION));
});

self.addEventListener('fetch', (event) => {
    const response = handleFetch(deps(), VERSION, event.request);
    if (response) {
        event.respondWith(response);
    }
});

self.addEventListener('message', (event) => {
    const data = event.data as { type?: string; url?: unknown } | null;
    if (data?.type === 'skip-waiting' && isShellRefreshOrigin(self.location.origin)) {
        const source = event.source;
        if (source && 'type' in source && source.type === 'window' && isShellPage(source.url, self.registration.scope)) {
            event.waitUntil(self.skipWaiting());
        }
    } else if (data?.type === 'cache-page' && typeof data.url === 'string') {
        event.waitUntil(cachePage(deps(), VERSION, data.url));
    }
});
