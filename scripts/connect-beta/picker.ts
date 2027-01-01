import type { DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
export { groupChoices, LoginPicker } from '../../extensions/connect/client/mesh/picker';

export type FillStep = 'lookup' | 'choose' | 'approval' | 'fill';

export function expiredStatus(step: FillStep) {
    switch (step) {
        case 'lookup': return 'Login search timed out. No approval was requested. Keep KeeWebX open and unlocked, then try Find logins again.';
        case 'choose': return 'Login selection expired. Choose a login after you click Find logins to request approval.';
        case 'approval': return 'No approval received in time. Keep KeeWebX open on the selected device and try again.';
        case 'fill': return 'The form did not confirm the fill in time. Check the fields before trying again.';
    }
}

export function lookupStatus(view: DiscoverySnapshot) {
    const count = (status: DiscoverySnapshot['sources'][number]['status']) =>
        view.sources.filter(source => source.status === status).length;
    const ready = count('ready'), pending = count('pending');
    const timedOut = count('timeout'), unavailable = count('unavailable'), skipped = count('skipped');
    const unconfirmed = count('unconfirmed');
    const counts = [
        `${ready} ready`,
        timedOut && `${timedOut} timed out`,
        unavailable && `${unavailable} did not respond`,
        unconfirmed && `${unconfirmed} not queried`,
        skipped && `${skipped} skipped`,
        pending && `${pending} waiting`
    ].filter(Boolean).join(' · ');
    if (view.checking) {
        const progress = pending ? 'Checking devices for logins…' : 'Checking the device list…';
        return view.sources.length ? `${progress} ${counts}.` : progress;
    }
    if (view.accounts.length) return 'Choose a login.';
    const retry = skipped ? ' Use Refresh devices to retry skipped devices.' : '';
    const partial = ready < view.sources.length ? ` ${counts}.${retry}` : '';
    if (!ready) {
        if (!view.sources.length) return 'No device available. Refresh the list under “Missing a device?”';
        return 'No device available for account selection. Keep KeeWebX open and unlocked, then retry the device check. No approval was requested.' + partial;
    }
    return 'No matching login shared. Check the full test URL including the path, then save and unlock the vault.' + partial;
}
