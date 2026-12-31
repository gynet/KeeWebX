import { useId, useRef, useState } from 'preact/hooks';
import { currentLocale, t } from 'app/i18n';
import { maxRequestsPerMember, type JoinEntry } from './join-request';
import type { runtime } from './runtime';
import type { Device } from './store';
import { deviceName } from './member-presence';

type Requests = Pick<ReturnType<typeof runtime>['joinRequests'], 'ready' | 'failed' | 'entries' | 'decide' | 'cancel' | 'reload'>;

// Keep invitations and the device list independent. An applicant cannot
// start a second setup while waiting, including after reopening the panel.
export function joinRequestView(requests: Requests) {
    const ready = requests.ready && !requests.failed;
    const now = Date.now();
    const entries = ready ? requests.entries.filter(({ role, status, request }) =>
        request.expiresAt > now && status !== 'admitted' && !(role === 'owner' && status === 'declined')) : [];
    const applying = entries.some(entry => entry.role === 'applicant');
    const atLimit = entries.filter(entry => entry.role === 'inviter').length >= maxRequestsPerMember;
    return { requests, entries, atLimit, canStart: ready && !applying && !atLimit };
}

function progress({ role, status, request }: JoinEntry, list: readonly Device[]) {
    if (status === 'declined') return t('The network owner declined this request.');
    if (status === 'approved') return t('Approved. Keep KeeWebX open on the new device and the owner’s device until they connect.');
    if (role === 'owner') return;
    // Only a member can resolve the owner's key to a name in its own directory.
    const owner = role === 'inviter' && list.find(device => device.key === request.ownerKey);
    if (role === 'inviter' && status === 'pending') return owner
        ? t('To send the request, keep KeeWebX open here and on the owner’s device ({}).', deviceName(owner))
        : t('To send the request, keep KeeWebX open here and on the owner’s device.');
    return owner
        ? t('Waiting for approval. Open Mesh → Devices on {} to review the request.', deviceName(owner))
        : t('Waiting for approval. Open Mesh → Devices on the network owner’s device to review the request.');
}

function Request({ entry, requests, list }: {
    entry: JoinEntry; requests: Requests; list: readonly Device[];
}) {
    const [action, setAction] = useState<'ready' | 'busy' | 'failed'>('ready');
    const inFlight = useRef(false);
    const titleId = useId();
    const { request, role, status } = entry;
    const title = role === 'applicant' ? t('Request to join Mesh') :
        deviceName({ name: request.applicantName, key: request.applicantKey });
    const inviter = role === 'owner' && list.find(device => device.key === request.inviterKey);
    const reviewing = role === 'owner' && status === 'pending';
    const cancelable = role === 'applicant' || (role === 'inviter' && status === 'pending');
    const message = progress(entry, list);
    const expiry = new Date(request.expiresAt);
    const busy = action === 'busy';

    async function update(decision: 'approve' | 'decline' | 'cancel') {
        if (inFlight.current || request.expiresAt <= Date.now()) return;
        inFlight.current = true;
        setAction('busy');
        try {
            if (decision === 'cancel') await requests.cancel(entry);
            else await requests.decide(entry, decision === 'approve');
            setAction('ready');
        } catch { setAction('failed'); }
        finally { inFlight.current = false; }
    }
    return <article class="mesh-join-request" aria-labelledby={titleId}>
        <strong id={titleId}>{title}</strong>
        {role === 'owner' && <small>{t('Invited by {}', deviceName(inviter || { key: request.inviterKey, name: '' }))}</small>}
        {reviewing && <small>{t('Mesh member · Can sync shared vaults. No vaults are shared by this approval.')}</small>}
        {message && <p role="status">{message}</p>}
        {status !== 'declined' && <time class="muted" dateTime={expiry.toISOString()}>
            {t('Expires {}', expiry.toLocaleString(currentLocale(), { dateStyle: 'short', timeStyle: 'short' }))}
        </time>}
        {action === 'failed' && <small role="alert">{t('Could not update this request. Try again.')}</small>}
        {reviewing ? <div class="device-sync__actions">
            <button class="pill pill--primary" type="button" disabled={busy}
                onClick={() => void update('approve')}>{t('Approve')}</button>
            <button class="link" type="button" disabled={busy}
                onClick={() => void update('decline')}>{t('Decline')}</button>
        </div> : (cancelable || status === 'declined') && <button class="link" type="button"
            disabled={busy} onClick={() => void update('cancel')}>
            {status === 'declined' ? t('Dismiss') : t('Cancel request')}
        </button>}
    </article>;
}

export function JoinRequests({ view, list }: {
    view: ReturnType<typeof joinRequestView>; list: readonly Device[];
}) {
    const { requests, entries, atLimit } = view;
    if (requests.failed) return <p role="alert">
        {t('Could not load join requests.')}
        {' '}<button type="button" class="link" onClick={() => void requests.reload()}>{t('Try again')}</button>
    </p>;
    if (!entries.length) return null;
    const title = t('Join requests');
    return <section class="kx-card mesh-join-requests" aria-label={title}>
        <h3>{title}</h3>
        {atLimit && <small role="status">{t('Wait for a request to finish or clear one before inviting another device.')}</small>}
        {entries.map(entry => <Request key={[entry.request.applicantKey, entry.request.inviterKey, entry.request.expiresAt,
            entry.role, entry.status].join('/')} entry={entry} requests={requests} list={list} />)}
    </section>;
}
