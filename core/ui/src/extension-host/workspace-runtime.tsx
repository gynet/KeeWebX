import type { ComponentChildren } from 'preact';
import type { AppModel } from 'models/app-model';
import { NewProtocolUiHost, useCoreConnect } from '@keewebx/connect';
import { useThemeStorageSync, useWorkspaceTheme } from '@keewebx/themes';
import { usePackRuntime } from './official-runtime';
import type { PanelContext } from './bundled-panels';

/** Page-scoped services stay mounted when settings close. Each hook owns its cleanup. */
export interface WorkspaceRuntime {
    readonly workspaceTheme?: Readonly<Record<string, string>>;
    readonly connect: Pick<PanelContext, 'sessions' | 'control'> & {
        readonly requestsUnlock: boolean;
        readonly dialogs: ComponentChildren;
        cancelUnlock(): void;
        cancelPrompts(): void;
    };
}

/** The workspace can cancel prompts on lock. The controller stays with Connect. */
export function useWorkspaceRuntime(model: AppModel, showUnlockView: () => void): WorkspaceRuntime {
    const { prompts, enabled, sessions, control, requestsUnlock, cancelUnlock } = useCoreConnect(model, showUnlockView);
    useThemeStorageSync();
    const officialTheme = usePackRuntime();
    return {
        workspaceTheme: useWorkspaceTheme(officialTheme),
        connect: {
            sessions, control, requestsUnlock, cancelUnlock,
            cancelPrompts: () => prompts.cancel(),
            dialogs: enabled && <NewProtocolUiHost controller={prompts} />
        }
    };
}
