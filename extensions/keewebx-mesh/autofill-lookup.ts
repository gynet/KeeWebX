import { check } from '@keewebx/crypto';
import type { AutofillHost, AutofillLink } from 'app/extension-host/sync-contribution';
import { getSessionAccess } from 'comp/app/session-access';
import { openedLocalHash } from 'hooks/local-save';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { clean } from './host';
import { autofillChanged, lookupAudience } from './autofill-records';
import { lookupReferences, lookupVersion } from './lookup-references';
import { lookupAncestry } from './lookup-ancestry';

interface Grant {
    readonly issuer: string;
    readonly vaultId: string;
    readonly decision: string;
    /** The full device-local authorization, including the copy binding on a recipient. */
    readonly pin: string;
}

/** Freeze one browser's authorized set for one short session. Never add a newly granted
 * vault or substitute a new decision while a user is choosing or approving an account. */
export async function openLookup(model: AppModel, host: AutofillHost, link: AutofillLink, cancel: AbortSignal,
    access: (file: FileModel) => Promise<Grant | undefined>) {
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
        const audience = await lookupAudience(link);
        const pins: { file: FileModel; db: FileModel['db']; editSeq: number; grant: Grant; head?: string }[] = [];
        for (const file of model.files) {
            signal.throwIfAborted();
            if (!file.active || file.demo || !clean(model, file)) continue;
            const { db, editSeq } = file;
            const grant = await access(file);
            if (grant) pins.push({ file, db, editSeq, grant, head: await openedLocalHash(model, file) });
        }
        check(pins.length, 'No authorized lookup vault');
        const current = () => !signal.aborted && session.isCurrent(epoch) && !document.hidden &&
            pins.every(({ file, db, editSeq }) => model.files.includes(file) && file.active &&
                file.db === db && file.editSeq === editSeq && clean(model, file));
        async function verify() {
            try {
                check(current(), 'Inactive lookup');
                await host.verify();
                for (const { file, grant, head } of pins) {
                    const next = await access(file);
                    check(next && next.pin === grant.pin && next.decision === grant.decision &&
                        next.vaultId === grant.vaultId && next.issuer === grant.issuer, 'Changed lookup permission');
                    check(await openedLocalHash(model, file) === head, 'Changed lookup snapshot');
                }
                check(current(), 'Inactive lookup');
            } catch (error) {
                end();
                throw error;
            }
        }
        async function references(file: FileModel, queryId: string, entryId: string) {
            const bound = pins.find(pin => pin.file === file);
            check(bound && current(), 'Inactive lookup');
            const refs = await lookupReferences({ ...bound.grant, audience, head: bound.head }, queryId, entryId);
            check(current(), 'Inactive lookup');
            return refs;
        }
        async function version(file: FileModel, queryId: string) {
            const bound = pins.find(pin => pin.file === file);
            const guard = () => check(current(), 'Inactive lookup');
            check(bound && current(), 'Inactive lookup');
            const history = bound.head ? await lookupAncestry(file.id, bound.grant.vaultId, bound.head, guard)
                : { ancestors: [], complete: false };
            const refs = await lookupVersion({ ...bound.grant, audience, head: bound.head }, queryId, history);
            guard();
            return refs;
        }
        await verify();
        return Object.freeze({ link, files: Object.freeze(pins.map(pin => pin.file)), signal, current, verify, references, version });
    } catch (error) {
        end();
        throw error;
    }
}
