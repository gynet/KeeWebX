import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { getSessionAccess } from 'comp/app/session-access';
import type { PasskeyCeremony } from 'comp/passkey/passkey-unlock';
import { enrollLocalPasskey, hasLocalPasskeyData, localPasskeyError } from './local-passkeys';
import { PromptDialog } from './prompt-dialog';
import { t } from './i18n';

export type StartPasskeySetup = (file: FileModel, password: string, keyFile?: { data: string }) => void;
type Stage = 'create' | 'verify';
type Prompt = { stage: Stage; resume?(): void };
const setupTimeout = 120_000;

// An async vault open can outlive the original user gesture. If the browser
// requires a click, repeat only the interrupted step, never the whole setup.
function automaticCeremony(signal: AbortSignal, show: (prompt: Prompt) => void): PasskeyCeremony {
    return async (stage, request) => {
        signal.throwIfAborted();
        show({ stage });
        const active = navigator.userActivation?.isActive;
        try {
            return await request(signal);
        } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof DOMException && error.name === 'NotAllowedError') ||
                (stage === 'create' && active === true)) throw error;
        }
        return new Promise((resolve, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            let resumed = false;
            show({ stage, resume() {
                if (resumed || signal.aborted) return;
                resumed = true;
                signal.removeEventListener('abort', abort);
                show({ stage });
                // The guarded request can also throw synchronously if this
                // vault changed while the browser was waiting for a tap.
                try { resolve(request(signal)); } catch (error) { reject(error); }
            } });
        });
    };
}

/** The unlock card unmounts when the vault opens. Keep only prompt state
 * on the workspace and bind the one-shot operation to that exact session. */
export function useUnlockPasskeySetup(model: AppModel) {
    const current = useRef<AbortController | undefined>(undefined);
    const [prompt, setPrompt] = useState<Prompt>();
    const [notice, setNotice] = useState('');
    useLayoutEffect(() => {
        const clear = () => {
            current.current?.abort();
            current.current = undefined;
            setPrompt(undefined);
            setNotice('');
        };
        const unsubscribe = getSessionAccess(model).subscribeInvalidation(clear);
        return () => { unsubscribe(); clear(); };
    }, [model]);
    useLayoutEffect(() => {
        if (!notice) return;
        const timer = window.setTimeout(() => setNotice(''), 9000);
        return () => clearTimeout(timer);
    }, [notice]);

    const start: StartPasskeySetup = (file, password, keyFile) => {
        if (current.current || !model.settings.canOpenSettings || hasLocalPasskeyData(model.fileInfos.get(file.id))) return;
        const controller = new AbortController();
        current.current = controller;
        const { signal } = controller;
        const live = () => !signal.aborted && model.settings.canOpenSettings;
        const timer = window.setTimeout(() => controller.abort(), setupTimeout);
        setNotice('');
        setPrompt({ stage: 'create' });
        const finish = (message: string) => {
            clearTimeout(timer);
            if (current.current !== controller) return;
            current.current = undefined;
            setPrompt(undefined);
            setNotice(message);
        };
        void enrollLocalPasskey(model, file, password, keyFile, live, automaticCeremony(signal, setPrompt), signal).then(
            () => finish(t('Passkey unlock saved in this browser. Keep your master password and any required key file.')),
            error => finish(signal.aborted ? t('Passkey setup stopped. Your password still works. The new passkey may remain in your provider.')
                : t(localPasskeyError(error)))
        );
    };

    return { start, content: <>
        {prompt && <PromptDialog title={t('Local passkey unlock')} icon="key" focusHeading
            cancel={() => current.current?.abort()} closeLabel={t('Cancel passkey setup')}
            confirm={prompt.resume} confirmLabel={prompt.stage === 'verify' ? t('Verify passkey') : t('Create passkey')}>
            <p role="status">{!prompt.resume ? t('Waiting for passkey…') : prompt.stage === 'verify'
                ? t('Your passkey was created. Verify it to finish enabling encrypted unlock.')
                : t('Your vault is open. Continue to create a passkey for your next unlock.')}</p>
        </PromptDialog>}
        {notice && <div class="command-status kx-overlay" role="status">{notice}{' '}
            <button type="button" class="link" onClick={() => setNotice('')}>{t('Dismiss')}</button>
        </div>}
    </> };
}
