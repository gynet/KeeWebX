import type { ComponentChildren } from 'preact';
import type { AppModel } from 'models/app-model';
import type { AutofillPanelProps, SyncContribution } from 'app/extension-host/sync-contribution';
import { CONNECT_SETTINGS_ID } from 'ui-kit/connect/app-server';
import { t } from 'app/i18n';
import type { ConnectMeshAccess } from './mesh-dependency';
import type { BrowserConnectionControl } from './connect';
import { ExtensionPreferences } from './connect-preferences';
import { ExtensionSessions, type ExtensionSessionsApi } from './connect-sessions';

declare const __KW_NEW_EXTENSION__: boolean;
declare const __KW_CONNECT_MESH_BETA__: boolean;
declare function require(module: './mesh/settings'): typeof import('./mesh/settings');

function meshHelp(status: ConnectMeshAccess['status']) {
    switch (status) {
        case 'missing': return t('Mesh is not included in this build. Use a KeeWebX build with Mesh for experimental connections.');
        case 'incompatible': return t('Update KeeWebX to get a compatible version of Mesh.');
        case 'disabled': return t('Enable device sync in Mesh to use experimental connections.');
        case 'checking': return t('Checking Mesh membership…');
        case 'not-joined': return t('Create or join a Mesh network on this device.');
        case 'ready': return t('This device has joined Mesh. Password requests still require separate approval.');
        case 'blocked': return t('Mesh is unavailable. Try again after checking device sync.');
    }
}

export function CoreConnectSettings({ model, sessions, control, mesh, browsers, onOpenMesh }: {
    model: AppModel;
    sessions?: ExtensionSessionsApi;
    control: BrowserConnectionControl;
    mesh: ConnectMeshAccess['status'];
    browsers?: ComponentChildren;
    onOpenMesh?: (trigger: HTMLButtonElement) => void;
}) {
    const preview = typeof __KW_CONNECT_MESH_BETA__ !== 'undefined' && __KW_CONNECT_MESH_BETA__ &&
        location.origin === 'https://beta.keewebx.app' && window.top === window;
    return <>
        {__KW_NEW_EXTENSION__ && <div class="cardlist">
            <label class="cardlist__row">
                <span>{t('Allow browser extension connections')}</span>
                <input type="checkbox" checked={control.enabled} onChange={event => {
                    const allow = event.currentTarget.checked;
                    event.currentTarget.checked = control.enabled;
                    control.setEnabled(allow);
                }} />
            </label>
            {control.enabled && <div id={CONNECT_SETTINGS_ID}>
                <p class="general-preferences__help">{preview ?
                    t('For a legacy browser connection, install the Connect userscript, allow it on this site and reload this tab.') :
                    t('To authorize the Connect userscript here, install it, allow it on this site and reload this tab.')}</p>
            </div>}
            {!control.enabled && !control.error && <p class="general-preferences__help" role="status">
                {t('Browser connections are paused.')}
            </p>}
            {control.error && <p class="extension-error" role="alert">{control.error}</p>}
        </div>}
        {__KW_NEW_EXTENSION__ && mesh === 'missing' &&
            <p class="general-preferences__help" data-connect-mesh={mesh}>{meshHelp(mesh)}</p>}
        {__KW_NEW_EXTENSION__ && mesh !== 'missing' && <section class="app-preferences">
            <h3 class="group-title">{t('Mesh (Beta)')}</h3>
            <div class="cardlist">
                {preview && control.setMeshAutofill && <label class="cardlist__row">
                    <span>{t('Autofill via Mesh')}</span>
                    <input type="checkbox" checked={!!control.meshAutofill} disabled={!control.enabled || mesh === 'incompatible'}
                        onChange={event => {
                            const allow = event.currentTarget.checked;
                            event.currentTarget.checked = !!control.meshAutofill;
                            if (event.isTrusted) control.setMeshAutofill?.(allow);
                        }} />
                </label>}
                {preview && control.setMeshAutofill && (!control.enabled || !control.meshAutofill) &&
                    <p class="general-preferences__help">
                        {!control.enabled ? t('Enable browser extension connections first.') :
                            t('Enable Autofill via Mesh to manage paired browsers and receive requests.')}
                    </p>}
                {preview && control.enabled && control.meshAutofill && mesh === 'ready' && <>
                    <p class="general-preferences__help">
                        <a href="/connect/keewebx-connect-sites.user.js" target="_blank" rel="noopener noreferrer">
                            {t('Install the Firefox userscript (Beta)')}
                        </a>
                        {' '}{t('Requires Violentmonkey. Click the KeeWebX key to pair once, then find logins for the current HTTPS site.')}
                    </p>
                    <p class="general-preferences__help">
                        {t('Pair a browser in Mesh → Devices → Add device. Check the autofill-only role and confirm on both devices.')}
                    </p>
                    {browsers && <section class="device-sync" aria-label={t('Connect devices')}>
                        <h3 class="mesh-section-title">{t('Connect devices')}</h3>
                        {browsers}
                    </section>}
                </>}
                {(!preview || mesh !== 'ready') &&
                    <p class="general-preferences__help" role="status" data-connect-mesh={mesh}>{meshHelp(mesh)}</p>}
                {onOpenMesh && (mesh === 'disabled' || mesh === 'not-joined' || mesh === 'ready') &&
                    <div class="cardlist__row">
                        <button type="button" class="link" onClick={event => onOpenMesh(event.currentTarget)}>
                            {t('Open Mesh settings')}
                        </button>
                    </div>}
            </div>
        </section>}
        <ExtensionPreferences enabled={__KW_NEW_EXTENSION__} />
        {sessions && <ExtensionSessions model={model} api={sessions} />}
    </>;
}

// Resolve only in the Beta build. The host binds these slots when both extensions are enabled.
interface MeshSurface {
    model: AppModel;
    mesh: ConnectMeshAccess;
    sync?: Pick<SyncContribution, 'openAutofill'>;
}
export function ConnectAutofillPanel({ sync, ...props }: MeshSurface & AutofillPanelProps) {
    const Panel = typeof __KW_CONNECT_MESH_BETA__ !== 'undefined' && __KW_CONNECT_MESH_BETA__ &&
        location.origin === 'https://beta.keewebx.app' && window.top === window
        ? require('./mesh/settings').AutofillPanel : undefined;
    return Panel && props.mesh.status === 'ready' && sync?.openAutofill ?
        <Panel {...props} mesh={props.mesh} open={sync.openAutofill} /> : null;
}

export function ConnectAutofillListener(props: MeshSurface) {
    const Listener = typeof __KW_CONNECT_MESH_BETA__ !== 'undefined' && __KW_CONNECT_MESH_BETA__ &&
        location.origin === 'https://beta.keewebx.app' && window.top === window
        ? require('./mesh/settings').AutofillListener : undefined;
    return Listener && props.mesh.status === 'ready' && props.sync?.openAutofill ?
        <Listener model={props.model} mesh={props.mesh} open={props.sync.openAutofill} /> : null;
}
