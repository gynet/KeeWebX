import { RuntimeInfo } from 'const/runtime-info';
import { getStorageNamespace } from 'comp/settings/storage-namespace';
import { isAppUpdateOrigin, isShellRefreshOrigin } from './app-update-origin';

function appContext(): boolean {
    return window.top === window && window.isSecureContext && !RuntimeInfo.devMode && !getStorageNamespace();
}

export function isHostedApp(): boolean {
    return isAppUpdateOrigin(location.origin) && appContext();
}

// This permission covers the app shell only. It never opts a deployment into
// hosted polling, manual version checks or updates of the Connect helper.
export function canRefreshAppShell(): boolean {
    return /^https?:$/.test(location.protocol) && isShellRefreshOrigin(location.origin) &&
        appContext() && 'serviceWorker' in navigator;
}

export function canUseAppUpdates(): boolean {
    return isHostedApp() && 'serviceWorker' in navigator;
}
