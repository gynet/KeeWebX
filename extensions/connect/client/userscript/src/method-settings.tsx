/** @jsxImportSource preact */
import { useEffect, useState } from 'preact/hooks';
import { chooseMethod, readChoice, supportsMesh, watchChoice, type Method } from './connection-method';

/** Only rendered inside the App's closed settings root, never on login sites. */
export function MethodSettings() {
    const [method, setMethod] = useState<Method>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(false);
    useEffect(() => {
        let generation = 0;
        const refresh = () => {
            const token = ++generation;
            void readChoice().then(choice => {
                if (generation === token) { setMethod(choice.method); setError(false); }
            }, () => { if (generation === token) setError(true); });
        };
        const stop = watchChoice(refresh);
        window.addEventListener('focus', refresh);
        refresh();
        return () => { ++generation; stop(); window.removeEventListener('focus', refresh); };
    }, []);
    if (!supportsMesh() && method !== 'mesh' && !error) return null;
    return <div class="connection-method">
        <label>Connection method
            <select data-connect-method="" value={error ? '' : method ?? ''} disabled={saving || (!method && !error)}
                onChange={async event => {
                    const next = event.currentTarget.value;
                    if (!event.isTrusted || saving || (next !== 'web-tab' && next !== 'mesh')) return;
                    setSaving(true);
                    try {
                        await chooseMethod(next);
                        setMethod((await readChoice()).method);
                        setError(false);
                    } catch { setError(true); }
                    finally { setSaving(false); }
                }}>
                {(!method || error) && <option disabled value="">Choose a method</option>}
                <option value="web-tab">Web Tab</option>
                <option value="mesh" disabled={!supportsMesh()}>Mesh (Beta)</option>
            </select>
        </label>
        {error ? <p role="alert">Check script storage and choose a connection method again.</p> :
            <p>{method === 'mesh' ?
                'Pair once at beta.keewebx.app. Approve each fill in the unlocked KeeWebX Beta app. Use test logins only.' :
                'Use your authorized KeeWebX tab. Keep it open and unlocked.'}</p>}
    </div>;
}
