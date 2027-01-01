import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { browserScope, isTemporaryInvitation, type PairReview } from '@keewebx/p2p/pairing';
import { pairingMode } from '@keewebx/p2p/transport';
import { download } from './download';
import { InvitationImage } from './invitation-image';
import { PairingConnection, type PairingPhase } from './pairing-connection';
import { PairingMethods } from './pairing-methods';
import { NetworkChoices, SetupHeader } from './setup-choices';
import type { BrowserPairAction, ConnectOptIn } from 'app/extension-host/sync-contribution';
import { applicantVersion, memberApplicantVersion, maxDeviceInvitationBytes, parseDeviceInvitation } from './member-invitation';
import { invitationFileAccept } from 'app/database-file-accept';
import { readCamera } from '@keewebx/p2p/camera';
import { connectionLog } from './connection-log';
import { readInvitation } from './invitation';
import { getSessionAccess } from 'comp/app/session-access';
import type { AppModel } from 'models/app-model';
import { t } from 'app/i18n';
import { runtime } from './runtime';
import type { PairingFailure, Replacement } from './pairing-record';
import { Icon } from 'ui-kit/mark';
import type { Device } from './store';

function pairingError(reason?: PairingFailure, mode: ReturnType<typeof pairingMode> = 'direct') {
    if (reason === 'create-first') return t('Create a network before adding Headless.');
    if (reason === 'expired') return t('This invitation is outside its 10-minute window. Check both device clocks and create a new code.');
    if (reason === 'relay') return t('Could not reach any discovery relay. Check your connection and the relay addresses on both devices, then create a new invitation.');
    if (reason === 'handshake') return t('The secure handshake failed. Create a new invitation and compare the codes again.');
    if (reason === 'different-network') return t('Leave your current network before joining another one.');
    if (reason === 'duplicate') return t('This device is already listed. Check the Devices tab on both devices.');
    if (reason === 'changed') return t('The device list changed during confirmation. Check the Devices tab before trying again.');
    if (reason === 'read-failed') return t('Could not read the device list. Check browser storage and try again.');
    if (reason === 'save-failed') return t('Could not save this device. Check browser storage and the device list before trying again.');
    if (reason === 'unconfirmed') return t('This device was saved here, but confirmation was interrupted. Check the other device before trying again.');
    if (reason === 'interrupted') return t('The connection closed before setup finished. Check the other device and try a new invitation.');
    if (mode === 'custom' && reason === 'timeout') return t('No device answered. Check that both devices use a common discovery relay and the same TURN type and URL.');
    if (mode === 'custom' && reason === 'peer') return t('Device found, but the connection failed. Check the temporary TURN credentials and network settings on both devices.');
    if (mode === 'fallback' && reason === 'peer') return t('Device found, but the connection failed. Check that both devices allow KeeWebX Relay and try again.');
    if (reason === 'peer') return t('The devices found each other but could not connect directly. Try the same Wi-Fi network or open Advanced settings on both devices.');
    if (reason === 'timeout') return t('The invitation timed out. Keep both pages visible, check that both devices use a common relay and try a new invitation.');
    return t('Could not add this device. Check your connection settings and try a new invitation.');
}
function inviteError(error: unknown) {
    const reason = error instanceof Error ? error.message : '';
    if (reason === 'camera') return t('Camera unavailable. Allow camera access, show your QR code or choose a file.');
    if (reason === 'headless-only') return t('Scan the Headless QR code shown in the terminal or open its invitation file.');
    if (reason === 'connect-limit') return t('Browser limit reached. Remove an unused browser to pair another.');
    if (reason === 'connect-unavailable') return t('Could not start Connect. Check Autofill via Mesh and try again.');
    if (reason === 'owner-only') return t('Ask the network owner to scan this code.');
    if (reason === 'member-only') return t('Ask a network member to scan this code.');
    if (reason === 'member-request') return t('Ask the network owner to scan this older code or create a new code on an updated device.');
    if (reason === 'owner-request') return t('Ask a member to scan this older code or create a new code on an updated device.');
    if (reason === 'qr') return t('No QR code found. Center the code, move closer and keep all four corners in the photo.');
    if (reason === 'size') return t('Choose a photo smaller than 18 MB or use the invitation file.');
    if (reason === 'expired') return pairingError(reason);
    if (reason === 'invitation' || reason === 'invalid member invitation' || error instanceof SyntaxError) {
        return t('Use the QR code or invitation file from Mesh.');
    }
    return t('Could not open the photo. Try a JPEG, PNG or the invitation file.');
}

function Comparison({ code, review, headless, needsApproval, bothConfirm, accepted, onConfirm }: {
    code: string; review?: PairReview; headless: boolean; needsApproval: boolean; bothConfirm: boolean; accepted: boolean; onConfirm?: () => void;
}) {
    const panel = useRef<HTMLDivElement>(null);
    const connect = review?.kind === 'connect';
    const remote = review?.remote;
    const sites = remote?.role === 'connect' && remote.origin === browserScope;
    // The QR or camera may have been scrolled in either direction. Reveal the
    // new step once, without stealing focus or moving it on status updates.
    useLayoutEffect(() => {
        panel.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    }, [code]);
    return <div class="device-sync__comparison" ref={panel}>
        <strong>{connect ? t('Connect browser') : headless ? t('Headless backup node') :
            needsApproval ? t('Request to join Mesh') : t('Mesh member')}</strong>
        {review && remote && <small style={{ overflowWrap: 'anywhere' }}>
            {remote.role === 'owner' ? t('Network owner') : remote.role === 'member' ? t('Inviting member') :
                remote.role === 'applicant' ? t('New device') : sites ? t('Scope') : remote.role === 'connect' ? t('Site') : t('Device')}
            {' · '}<bdi>{sites ? t('HTTPS sites') : remote.role === 'connect' ? remote.origin : remote.name}</bdi>
            {' · '}<bdi>{review.key.slice(-10)}</bdi>
        </small>}
        {sites && <small>{t('This browser can find matching accounts across websites in vaults you allow. Each password needs your approval.')}</small>}
        {!needsApproval && <small class="muted">{connect ?
            t('Autofill requests only. No database, backup or network management access.') : headless ?
            t('Stores encrypted backups for authorized vaults. Cannot unlock them.') :
            t('Can sync shared vaults. Vault owners control access.')}</small>}
        <p>{bothConfirm ? t('Compare the codes and confirm on both devices.') :
            onConfirm ? t('Check that both devices show the same code.') :
            t('If the codes match, confirm on the other device.')}</p>
        <strong class="device-sync__code" role="status">{code.slice(0, 5)} {code.slice(5)}</strong>
        {needsApproval && <small class="muted">{t('The network owner must approve this request within 24 hours.')}</small>}
        {onConfirm && (accepted ? <p role="status">{bothConfirm ? t('Waiting for the other device to confirm…') :
            needsApproval ? t('Submitting request…') : t('Adding device…')}</p> :
            <button type="button" class="pill pill--primary" onClick={event => {
                if (document.hidden || (review && !event.isTrusted) || (connect && !document.hasFocus())) return;
                onConfirm();
            }}>
                {connect ? t('Approve browser') : needsApproval ? t('Codes match. Request approval') : t('Codes match. Connect')}
            </button>)}
    </div>;
}

interface Props {
    model: AppModel;
    browser?: BrowserPairAction;
    connectOptIn?: ConnectOptIn;
    role: 'owner' | 'member' | 'detached';
    joining: boolean;
    setJoining(value: boolean): void;
    onCreate(): Promise<void>;
    onAdded(device: Device): void;
    onStart(): void;
    onSettings(): void;
    onBusy?(busy: boolean): void;
}

export function DeviceSetup({ model, role, browser, connectOptIn, joining, setJoining, onCreate, onAdded, onStart, onBusy, onSettings }: Props) {
    const sync = runtime(model);
    const member = role === 'member';
    const owner = role === 'owner';
    const canInvite = owner || member;
    const [reverse, setReverse] = useState(false);
    const [adding, setAdding] = useState(false);
    const [headless, setHeadless] = useState(false);
    const methods = canInvite ? adding : joining;
    const [invite, setInvite] = useState('');
    const [code, setCode] = useState('');
    const [review, setReview] = useState<PairReview>();
    const [busy, setBusy] = useState(false);
    useLayoutEffect(() => {
        if (!busy || !onBusy) return;
        onBusy(true);
        return () => onBusy(false);
    }, [busy, onBusy]);
    const [creating, setCreating] = useState(false);
    const [phase, setPhase] = useState<PairingPhase>('discovery');
    const [accepted, setAccepted] = useState(false);
    const [needsApproval, setNeedsApproval] = useState(false);
    const [replacement, setReplacement] = useState<Replacement>();
    const [awaitingForeground, setAwaitingForeground] = useState(false);
    const decision = useRef<(replace: boolean) => void>(undefined);
    const [error, setError] = useState('');
    const [connectRejected, setConnectRejected] = useState(false);
    const [reading, setReading] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [cameraUnavailable, setCameraUnavailable] = useState(false);
    const video = useRef<HTMLVideoElement>(null);
    const scan = useRef<AbortController>(undefined);
    const liveCamera = typeof navigator.mediaDevices?.getUserMedia === 'function' && !cameraUnavailable;
    const touch = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;
    const pending = useRef<() => void>(undefined);
    const camera = useRef<HTMLInputElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const manual = useRef<HTMLTextAreaElement>(null);
    const generation = useRef(0);
    const job = useRef<Awaited<ReturnType<typeof sync.startDeviceSetup>>>(undefined);
    function decide(replace: boolean) {
        decision.current?.(replace);
        decision.current = undefined;
        setReplacement(undefined);
    }
    function cancel() {
        generation.current++;
        decide(false);
        setAwaitingForeground(false);
        pending.current = undefined;
        scan.current?.abort();
        scan.current = undefined;
        setScanning(false);
        setReading(false);
        setHeadless(false);
        setReview(undefined);
        setConnectRejected(false);
        setNeedsApproval(false);
        setReverse(false);
        if (manual.current) manual.current.value = '';
        job.current?.stop();
        job.current = undefined;
        setInvite(''); setBusy(false); setCode(''); setAccepted(false); setPhase('discovery');
    }
    useLayoutEffect(() => {
        const visibility = () => {
            // The camera and picker belong to this view. Once started, the
            // device session independently handles the comparison window.
            if (document.hidden) {
                if (!job.current) cancel();
                return;
            }
            setAwaitingForeground(false);
            pending.current?.();
        };
        const unsubscribe = getSessionAccess(model).subscribeInvalidation(cancel);
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('pagehide', cancel);
        return () => {
            unsubscribe();
            document.removeEventListener('visibilitychange', visibility);
            window.removeEventListener('pagehide', cancel);
            cancel();
        };
    }, [model, sync.config, sync.turn]);
    const previousRole = useRef(role);
    useLayoutEffect(() => {
        if (previousRole.current !== role) {
            // A joining device may receive its new role just before the final receipt.
            if (previousRole.current !== 'detached') cancel();
            previousRole.current = role;
            setAdding(false);
            setError('');
        }
    }, [role]);
    function navigate(adding: boolean) {
        cancel();
        setError('');
        setAdding(adding);
    }
    async function create() {
        if (creating || busy || canInvite) return;
        setCreating(true);
        setError('');
        try { await onCreate(); }
        catch { setError(t('Could not create the network. Check browser storage and try again.')); }
        finally { setCreating(false); }
    }
    function showCode() {
        void start();
    }
    function scanCode(event: MouseEvent) {
        if (liveCamera) void start('camera', event);
        else (touch ? camera : picker).current?.click();
    }
    async function start(source?: File | 'camera' | { text: string }, event?: Event) {
        const showJoinCode = !canInvite && !source ? 'owner' : undefined;
        if (creating || !methods) return;
        cancel();
        onStart();
        setReverse(!!showJoinCode);
        setBusy(true); setError('');
        const attempt = generation.current;
        const current = () => attempt === generation.current;
        let expectHeadless = false;
        const failed = (reason?: PairingFailure, incompatible?: PairReview['remote']['role']) => {
            if (!current()) return;
            cancel();
            if (reason === 'different-network') {
                if (incompatible === 'connect') {
                    if (!owner) return setError(t('Only the network owner can add a Connect browser.'));
                    if (browser?.disabled) return setError(inviteError(Error('connect-limit')));
                    if (connectOptIn) return setConnectRejected(true);
                    if (!browser) return setError(t('Connect is not ready on this device. Check Connect settings and try again.'));
                    return setError(t('Use the supported Connect site on the other device and try a new QR code.'));
                }
                if (incompatible === 'headless') return setError(member ?
                    t('Only the network owner can add a Headless backup node.') : pairingError('create-first'));
                if (incompatible === 'applicant') return setError(t('On a device already in the network, choose Add device and try again.'));
            }
            setError(expectHeadless && reason === 'different-network' ? inviteError(Error('headless-only')) :
                pairingError(reason, pairingMode(sync.config.network)));
        };
        let text: string | undefined;
        let request = member;
        if (source) {
            try {
                if (source === 'camera') {
                    setScanning(true);
                    scan.current = new AbortController();
                    try {
                        text = await readCamera(video.current!, scan.current.signal);
                    } catch (reason) {
                        if (!current() || (reason instanceof Error && reason.message === 'qr')) throw reason;
                        setCameraUnavailable(true);
                        throw Error('camera');
                    }
                } else if (source instanceof File) {
                    setReading(true);
                    text = await readInvitation(source, current);
                } else {
                    text = source.text;
                }
                if (!current()) return;
                // Only legacy codes carry routing information. A new QR always
                // opens the same temporary channel, with no implied role.
                if (!isTemporaryInvitation(text)) {
                    if (owner && browser?.accepts(text)) {
                        if (browser.disabled) throw Error('connect-limit');
                        if (!event || !browser.start(event, text)) throw Error('connect-unavailable');
                        cancel();
                        return;
                    }
                    const invitation = parseDeviceInvitation(text);
                    // Legacy kwx2 does not carry a role. The scanner must confirm
                    // Headless on the authenticated channel before it can save.
                    expectHeadless = owner && (invitation.role === 'headless' || invitation.version === 'kwx2');
                    setHeadless(expectHeadless);
                    if (canInvite && invitation.role === 'browser') return failed('different-network');
                    if (member && invitation.role === 'headless') throw Error('owner-only');
                    if (member && invitation.version !== memberApplicantVersion) throw Error('member-request');
                    if (!owner && invitation.role === 'headless') return failed('create-first');
                    if (!owner && invitation.version === applicantVersion) throw Error('owner-only');
                    if (!member && invitation.version === memberApplicantVersion) throw Error(owner ? 'owner-request' : 'member-only');
                    setReverse(invitation.role === 'applicant');
                    request = member || invitation.version === 'kwxm1';
                }
                setScanning(false);
                setReading(false);
            } catch (error) {
                if (current()) {
                    connectionLog.record('pair.scan_failed');
                    cancel();
                    setError(inviteError(error));
                }
                return;
            }
        }
        setNeedsApproval(request);
        try {
            const result = await sync.startDeviceSetup(text, {
                current, failed, showJoinCode, expectHeadless, temporary: true, browser: owner ? browser : undefined,
                connectDisabled: owner && connectOptIn ? true : undefined,
                invite(text) { if (current()) setInvite(text); },
                retrying(reason) { if (current()) setPhase(reason === 'relay' ? 'relay' : 'retry'); },
                negotiating() { if (current()) setPhase('direct'); },
                verifying() { if (current()) setPhase('verifying'); },
                compare(code, next) {
                    if (!current()) return;
                    if (next) {
                        request = next.kind === 'request';
                        setReview(next);
                        setNeedsApproval(request);
                        setHeadless(next.kind === 'backup');
                        setReverse(true);
                    }
                    setCode(code);
                },
                awaitingForeground() { if (current()) setAwaitingForeground(true); },
                confirmReplacement(action) {
                    if (!current()) return Promise.resolve(false);
                    return new Promise<boolean>(resolve => {
                        decision.current = resolve;
                        setReplacement(action);
                    });
                },
                requested() {
                    if (current()) navigate(false);
                },
                paired(device) {
                    if (!current()) return;
                    navigate(false);
                    if (!request) onAdded(device);
                }
            });
            if (!current()) result.stop();
            else job.current = result;
        } catch { failed(); }
    }
    function selected(input: HTMLInputElement, event: Event) {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        // A native camera picker can return a file before the page is visible.
        // Only resume the file selected by the user.
        if (document.hidden) pending.current = () => void start(file, event);
        else void start(file, event);
    }
    function activeStep() {
        if (replacement) return <>
            <p role="status">{replacement === 'admit-backup' ?
                t('All members will see this backup device. Existing backups stay on it. Choose which vaults to back up again after it joins.') :
                t('This device is already listed. Replacing its connection stops sharing with it. Existing vaults and backups are kept.')}</p>
            <button type="button" class="pill pill--tinted" onClick={() => {
                setAccepted(true);
                decide(true);
            }}>{replacement === 'admit-backup' ? t('Add to Mesh') : t('Replace connection')}</button>
        </>;
        if (accepted && !invite && !reverse) return <p role="status">{t('Adding device…')}</p>;
        if (scanning) return <p role="status">{t('Fit the entire code in the frame. Scanning stays on this device.')}</p>;
        if (reading) return <p role="status">{t('Reading invitation…')}</p>;
        if (code) return <Comparison code={code} review={review} headless={headless} needsApproval={needsApproval} bothConfirm={reverse} accepted={accepted}
            onConfirm={invite || reverse ? () => {
                setAccepted(true);
                void job.current?.accept?.();
            } : undefined} />;
        if (invite) return <>
            <InvitationImage text={invite} alt={t('Private invitation code')} />
            <p>{canInvite ?
                t('Scan this code on the other device. Check the requested access and compare both codes before approving.') :
                t('On an existing device, choose Add device and scan this code. A member can submit your request to the network owner.')}</p>
            <small>{t('Keep this code private. It expires in 10 minutes.')}</small>
            <button type="button" class="pill" onClick={() => download('invite.kwx-pair', invite)}>{t('Download invitation')}</button>
            <details>
                <summary>{t('Private invitation code')}</summary>
                <textarea class="input" aria-label={t('Private invitation code')} value={invite} readOnly
                    autoComplete="off" spellcheck={false} />
            </details>
        </>;
        return phase === 'discovery' && <p role="status">{t('Connecting to the other device…')}</p>;
    }
    const connecting = !code && !replacement && !accepted;
    return <div class="device-sync__setup" data-awaiting-foreground={awaitingForeground || undefined}>
        {busy && <div class="device-sync__actions">
            <button type="button" class="pill" onClick={cancel}>{t('Cancel')}</button>
            {connecting && <button type="button" class="link" onClick={() => {
                cancel();
                onSettings();
            }}>{t('Cancel and check settings')}</button>}
        </div>}
        {(methods || busy) && connecting && <PairingConnection network={sync.config.network} phase={busy ? phase : undefined}
            onSettings={onSettings} />}
        {busy && !headless && connecting && phase === 'discovery' && (scanning || (invite && liveCamera)) &&
            <button type="button" class="link" onClick={event => {
                if (scanning) showCode();
                else scanCode(event);
            }}>{scanning ? t('Show QR code instead') : t('Scan QR code instead')}</button>}
        {!busy && !canInvite && !joining && <NetworkChoices creating={creating} create={create}
            join={() => { setError(''); setJoining(true); }} />}
        {!busy && canInvite && !adding &&
            <button type="button" class="pill pill--primary device-sync__add" onClick={() => navigate(true)}>
                <Icon name="plus" size={20} />{t('Add device')}
            </button>}
        {!busy && methods && <>
            <SetupHeader title={canInvite ? t('Add device') : t('Join existing network')}
                joining={!canInvite} back={() => {
                    navigate(false);
                    if (!canInvite) setJoining(false);
                }} />
            {owner && connectOptIn && <div class="device-sync__actions">
                <small role={connectRejected ? 'alert' : undefined}>
                    {connectOptIn.disabled === 'both' ?
                        t('Autofill via Mesh is off. Turn on “Allow browser extension connections”, then “Autofill via Mesh” to pair a browser.') :
                        connectOptIn.disabled === 'connections' ?
                            t('Browser connections are off. Turn on “Allow browser extension connections” to pair a browser.') :
                            t('Autofill via Mesh is off. Turn it on to pair a browser.')}
                    {connectRejected && <> {t('Then try a new QR code.')}</>}
                </small>
                <button type="button" class="link" onClick={connectOptIn.openSettings}>{t('Open Connect settings')}</button>
            </div>}
            <PairingMethods show={showCode} scan={scanCode}
                scanLabel={t(liveCamera ? 'Scan QR code' : touch ? 'Take a QR photo' : 'Open invitation')} />
            <div class="device-sync__options">
                <button type="button" class="link" disabled={creating} onClick={() => picker.current?.click()}>
                    <Icon name="folder" size={18} />{t('Choose QR photo or file')}
                </button>
                <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={e => selected(e.currentTarget, e)} />
                <input ref={picker} type="file" hidden accept={invitationFileAccept(navigator)} onChange={e => selected(e.currentTarget, e)} />
            </div>
            <details>
                <summary>{t('Enter code manually')}</summary>
                <textarea class="input" ref={manual} aria-label={t('Private invitation code')}
                    maxLength={maxDeviceInvitationBytes} autoComplete="off" autoCapitalize="off" spellcheck={false} />
                <button class="pill" type="button" onClick={event => {
                    const text = manual.current?.value.trim();
                    if (text) void start({ text }, event);
                    else manual.current?.focus();
                }}>{t('Use invitation')}</button>
            </details>
            <small class="muted device-sync__setup-hint">
                {member ? t('The network owner must approve new devices. You can invite a phone, tablet or computer. Only the owner can add Headless or a Connect browser.') : <>
                    {owner && <>{t('To add a Headless backup device, scan the QR code in its terminal or open its invitation file.')} </>}
                    {t('Adding a device does not share any vaults. Only accept invitations from devices you trust.')}
                </>}
            </small>
        </>}
        {methods && liveCamera &&
            <video ref={video} hidden={!scanning} muted playsInline disablePictureInPicture disableRemotePlayback />}
        {busy && activeStep()}
        {error && <p role="alert">{error}</p>}
    </div>;
}
