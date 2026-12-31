import { check } from '@keewebx/crypto';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { clean } from './host';
import { autofillChanged } from './autofill-records';

/** Freeze one browser's authorized set for one short session. Never add a newly granted
 * vault or substitute a new decision while a user is choosing or approving an account. */
export async function openLookup(model: AppModel, host: AutofillHost, link: AutofillLink, cancel: AbortSignal,
    access: (file: FileModel) => Promise<string | undefined>) {
    const stop = new AbortController();
    const signal = AbortSignal.any([host.signal, cancel, stop.signal, AbortSignal.timeout(120_000)]);
    signal.throwIfAborted();
    const end = () => stop.abort();
    const session = getSessionAccess(model);
    const epoch = session.epoch;
    const unsubscribe = session.subscribeInvalidation(end);
    signal.addEventListener('abort', unsubscribe, { once: true });
    window.addEventListener(autofillChanged, end, { signal });
    window.addEventListener('storage', event => {
        if (!event.key || event.key === autofillChanged) end();
    }, { signal });
    try {
        await host.verify();
        const pins: { file: FileModel; db: FileModel['db']; editSeq: number; decision: string }[] = [];
        for (const file of model.files) {
            signal.throwIfAborted();
            if (!file.active || file.demo || !clean(model, file)) continue;
            const { db, editSeq } = file;
            const decision = await access(file);
            if (decision) pins.push({ file, db, editSeq, decision });
        }
        check(pins.length, 'No authorized lookup vault');
        const current = () => !signal.aborted && session.isCurrent(epoch) && !document.hidden &&
            pins.every(({ file, db, editSeq }) => model.files.includes(file) && file.active &&
                file.db === db && file.editSeq === editSeq && clean(model, file));
        async function verify() {
            try {
                check(current(), 'Inactive lookup');
                await host.verify();
                for (const { file, decision } of pins) {
                    check(await access(file) === decision, 'Changed lookup permission');
                }
                check(current(), 'Inactive lookup');
            } catch (error) {
                end();
                throw error;
            }
        }
        await verify();
        return Object.freeze({ link, files: Object.freeze(pins.map(pin => pin.file)), signal, current, verify });
    } catch (error) {
        end();
        throw error;
    }
}
