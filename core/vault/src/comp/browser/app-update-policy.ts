import { RuntimeInfo } from 'const/runtime-info';
import { getStorageNamespace } from 'comp/settings/storage-namespace';
import { isAppUpdateOrigin } from './app-update-origin';

export function isHostedApp(): boolean {
    return isAppUpdateOrigin(location.origin) && window.top === window && window.isSecureContext &&
        !RuntimeInfo.devMode && !getStorageNamespace();
}

export function canUseAppUpdates(): boolean {
    return isHostedApp() && 'serviceWorker' in navigator;
}
