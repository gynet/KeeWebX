import { useEffect, useRef, useState } from 'preact/hooks';
import { AutofillPanel as DirectPanel, type Surface } from './autofill';
import type { AutofillPanelProps } from 'app/extension-host/sync-contribution';
import type { SyncContribution, ConnectVaultBinding } from 'app/extension-host/sync-contribution';
import type { AppModel } from 'models/app-model';
import type { FileModel } from 'models/file-model';
import { t } from 'app/i18n';
import { vaultDisplayName } from 'app/vault-location';
import { receiveMemberGrant, approvalRoute, isConnectBrowserRequest } from '@keewebx/connect-sdk/mesh/provider';
import { betaOrigin as site, betaDemo as enrollment } from './beta';
import { ConnectVaultOwner } from './owner';
import { BrowserInvitation, ScanConnect } from './scan';
import { serveUnlockedMember } from './member';
import { requireConnectMesh, type ConnectMeshAccess } from '../mesh-dependency';

const ttlMs = 120_000;
type Peer = ConnectVaultBinding['nodes'][number];
type Client = Awaited<ReturnType<ConnectVaultOwner['invite']>>;
interface View {
    status: string;
    selection?: { node?: Peer; member?: Peer; clientKey?: string };
    nodes?: readonly Peer[];
    members?: readonly Peer[];
    invitation?: string;
    prompt?: { label: string; value: string; answer(accept: boolean): void };
    action?: 'invite' | 'authorize' | 'receive' | 'withdraw';
    expires?: number;
}

/** Only descriptive fields and explicit actions reach the view. A settings
 * session owns one pinned vault and can authorize at most one request. */
export class ConnectApprovalSession {
    private readonly lifetime = new AbortController();
    private host?: ConnectVaultBinding;
    private owner?: ConnectVaultOwner;
    private client?: Client;
    private running = false;
    private node = '';
    private member = '';
    private action?: View['action'];
    private expiry?: ReturnType<typeof setTimeout>;

    constructor(private readonly mesh: ConnectMeshAccess, private readonly update: (view: View) => void) {}

    private show(view: View) {
        if (this.lifetime.signal.aborted) return;
        this.action = view.action;
        const selection = this.node && (view.action || view.prompt) ? {
            node: this.host?.nodes.find(peer => peer.key === this.node),
            member: this.host?.members.find(peer => peer.key === this.member),
            clientKey: this.client?.clientKey
        } : undefined;
        this.update({ ...view, selection });
    }

    readonly close = () => {
        clearTimeout(this.expiry);
        this.lifetime.abort();
        this.owner?.close();
        this.host = this.owner = this.client = undefined;
    };

    async start(open: (signal: AbortSignal) => Promise<ConnectVaultBinding>) {
        try {
            const signal = AbortSignal.any([this.lifetime.signal, requireConnectMesh(this.mesh)]);
            const host = await open(signal);
            signal.throwIfAborted();
            host.signal.throwIfAborted();
            if (!host.current() || !host.nodes.length || (host.role === 'owner' && !host.members.length)) {
                throw Error('No eligible devices');
            }
            this.host = host;
            host.signal.addEventListener('abort', () => {
                this.show({ status: t('Access changed. Start a new session.') });
                this.close();
            }, { once: true, signal: this.lifetime.signal });
            this.show(host.role === 'owner' ? {
                status: t('Choose one Headless node and one trusted Member. Compare both codes before pairing.'),
                action: 'invite', nodes: host.nodes, members: host.members
            } : {
                status: t('Choose the same Headless node as the owner and select “Receive one request”. You will review the account before sharing.'),
                action: 'receive', nodes: host.nodes
            });
        } catch {
            this.show({ status: t('Check the signed device list, two-way vault share and Headless setup.') });
            this.close();
        }
    }

    private decide(label: string, value: string, signal: AbortSignal) {
        signal.throwIfAborted();
        return new Promise<boolean>(resolve => {
            const cancel = () => finish(false);
            let answered = false;
            const finish = (approved: boolean) => {
                if (answered) return;
                answered = true;
                signal.removeEventListener('abort', cancel);
                this.show({ status: t('Checking permissions…') });
                resolve(approved && !signal.aborted && !this.lifetime.signal.aborted);
            };
            signal.addEventListener('abort', cancel, { once: true });
            this.show({ status: label, prompt: { label, value, answer: finish } });
        });
    }

    async run(action: NonNullable<View['action']>, node: string, member: string, browserRequest?: string) {
        const host = this.host;
        if (!host || this.running || this.lifetime.signal.aborted || action !== this.action) return;
        this.running = true;
        const signal = AbortSignal.any([host.signal, this.lifetime.signal]);
        try {
            this.show({ status: t('Checking permissions…') });
            signal.throwIfAborted();
            requireConnectMesh(this.mesh);
            await host.verifyDirectory();
            signal.throwIfAborted();
            if (action === 'invite' || action === 'receive') {
                if (!host.nodes.some(n => n.key === node) ||
                    (action === 'invite' && !host.members.some(m => m.key === member))) throw Error('Select a device');
                this.node = node;
                this.member = member;
            }
            if (action === 'invite') {
                const owner = this.owner = new ConnectVaultOwner({
                    mesh: this.mesh, transport: host.transport, network: host.network, identity: host.identity, signal,
                    database: () => host.database(), directory: () => host.directory(),
                    verifyDirectory: () => host.verifyDirectory(),
                    // This preview only supports delegated, explicitly reviewed fills.
                    confirm: async () => false
                });
                this.client = await owner.invite(site, {
                    invite: invitation => this.show({ status: t('Choose “Scan owner QR” in the requesting browser. Keep this code private.'), invitation }),
                    confirm: (code, active) => this.decide(t('Do both devices show this code for the same site?'), code, active)
                }, signal, browserRequest);
                this.show({ status: t('The browser now waits for approval automatically. Once the Member selects “Receive one request”, choose “Authorize one attempt”. The authorization lasts two minutes.'),
                    action: 'authorize' });
            } else if (action === 'authorize') {
                if (!this.client || this.client.origin !== site) throw Error('Wrong client');
                await host.authorizeMember(this.member, this.node, site, signal);
                signal.throwIfAborted();
                const target = { nodeKey: this.node, memberKey: this.member, vaultId: host.vaultId,
                    rosterSignature: host.rosterSignature };
                const grant = await this.owner!.delegate(this.client, {
                    nodeSecret: host.getNodeSecret(this.node), memberSecret: host.getMemberSecret(this.member),
                    target, ttlMs, authorized: () => host.authorized(this.member, this.node),
                    confirm: async client => client.origin === site && client.clientKey === this.client?.clientKey
                }, signal);
                signal.throwIfAborted();
                this.show({ status: t('Headless acknowledged. The owner can go offline. Keep this panel open to revoke early.'),
                    action: 'withdraw', expires: grant.expires });
                this.expiresAt(grant.expires);
            } else if (action === 'withdraw') {
                await this.owner!.revokeDelegated(this.client!, signal);
                this.show({ status: t('Headless confirmed revocation.') });
                this.close();
            } else {
                await this.receive(host, signal);
            }
        } catch {
            if (signal.aborted) return;
            if (action === 'withdraw') {
                this.show({ status: t('Revocation unconfirmed. Retry or wait for expiry.'), action: 'withdraw' });
            } else {
                this.show({ status: t('Request ended. If delivery was interrupted, a grant may remain valid until expiry.') });
                this.close();
            }
        } finally { this.running = false; }
    }

    private expiresAt(deadline: number) {
        this.expiry = setTimeout(() => {
            this.show({ status: t('Authorization expired') });
            this.close();
        }, Math.max(0, deadline - Date.now()));
    }

    private async receive(host: ConnectVaultBinding, signal: AbortSignal) {
        this.show({ status: t('Waiting for the owner to authorize this site and vault…') });
        await host.acceptMembership(this.node, site, signal);
        signal.throwIfAborted();
        const { networkId, ownerKey, vaultId, rosterSignature, identity, network, transport } = host;
        const nodeKey = this.node;
        const current = () => !signal.aborted && host.current() && host.authorized(identity.publicKey, nodeKey);
        const pin = { networkId, ownerKey, vaultId, rosterSignature, nodeKey };
        const endpoint = { identity, network, transport, signal, current };
        const grant = await receiveMemberGrant(endpoint, pin, host.getOwnerSecret(), site, scope =>
            current() && !host.directory().devices.some(device => device.key === scope.clientKey));
        const route = await approvalRoute(network, grant, host.getNodeSecret(nodeKey));
        signal.throwIfAborted();
        this.expiresAt(grant.expires);
        this.show({ status: t('Keep the vault unlocked while waiting for the browser.'), expires: grant.expires });
        let approved = false;
        await serveUnlockedMember({ ...endpoint, route, peerKey: nodeKey, timeoutMs: ttlMs }, grant, site, {
            ...pin, mesh: this.mesh, vaultOwnerKey: host.vaultOwnerKey, membership: host.membership,
            database: () => host.database(), authorized: candidate => current() && candidate.id === grant.id,
            verifyAccess: () => host.verifyDirectory(),
            confirm: async (request, entry, active) => {
                if (request.origin !== site || entry.origin !== site || request.peerKey !== grant.clientKey) return false;
                approved = await this.decide(t('Share this username and password once with the displayed site?'), entry.account, active);
                return approved;
            }
        });
        this.show({ status: approved ? t('Approval sent. Check the login form.') : t('Request declined.') });
        this.close();
    }
}

interface Props {
    model: AppModel;
    mesh: ConnectMeshAccess;
    sync: Pick<SyncContribution, 'listConnectVaults' | 'openConnect'>;
}

export function MeshApprovalSettings({ model, mesh, sync }: Props) {
    const session = useRef<ConnectApprovalSession | undefined>(undefined);
    const [view, setView] = useState<View>();
    const [file, chooseFile] = useState<FileModel>();
    const [node, chooseNode] = useState('');
    const [member, chooseMember] = useState('');
    const [scanning, setScanning] = useState(false);
    const files = sync.listConnectVaults?.(model) ?? [];
    const reset = () => {
        session.current?.close();
        session.current = undefined;
        setScanning(false);
        setView(undefined);
        chooseFile(undefined);
        chooseMember('');
        chooseNode('');
    };
    const signal = mesh.status === 'ready' ? mesh.signal : undefined;
    useEffect(() => {
        const stop = () => reset();
        window.addEventListener('pagehide', stop);
        signal?.addEventListener('abort', stop);
        return () => {
            signal?.removeEventListener('abort', stop);
            window.removeEventListener('pagehide', stop);
            session.current?.close();
        };
    }, [signal]);
    if (!signal || signal.aborted || !sync.openConnect) return null;
    const { action, prompt, selection } = view ?? {};
    const scanningRequest = scanning && action === 'invite';
    const demoUrl = <p>{t('URL')} · <bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{enrollment}</bdi></p>;
    const buttons = {
        invite: t('Show QR code'), authorize: t('Authorize one attempt'),
        receive: t('Receive one request'), withdraw: t('Revoke on Headless')
    };
    const trusted = (event: Event) => event.isTrusted && document.hasFocus() && !document.hidden && !signal.aborted;
    const peer = (list: readonly Peer[], value: string, choose: (key: string) => void, label: string) =>
        <label class="vault-form__field">{label}
            <select class="input" value={value} disabled={scanningRequest} onChange={e => choose(e.currentTarget.value)}>
                <option value="">—</option>
                {list.map(item => <option value={item.key} key={item.key}>{item.name} · {item.key.slice(-10)}</option>)}
            </select>
        </label>;
    return <section class="app-preferences">
        <h3 class="group-title">{t('One-time fill via Headless (Beta)')}</h3>
        <p>{t('Use synthetic data only. The website can read the filled login. No backup or vault access is granted to the script.')}</p>
        <p>
            <a href={enrollment} target="_blank" rel="noopener noreferrer">{t('Open Connect')}</a>
        </p>
        {!prompt && demoUrl}
        {!view ? <>
            <label class="vault-form__field">{t('Database')}
                <select class="input" onChange={e => chooseFile(files.find(f => f.id === e.currentTarget.value))} value={file?.id ?? ''}>
                    <option value="">—</option>
                    {files.map(f => <option key={f.id} value={f.id}>{vaultDisplayName(model, f)}</option>)}
                </select>
            </label>
            <button type="button" class="pill" disabled={!file || !files.includes(file)} onClick={event => {
                if (!trusted(event) || !file || !files.includes(file) || session.current) return;
                setView({ status: t('Checking permissions…') });
                const instance = session.current = new ConnectApprovalSession(mesh, setView);
                void instance.start(abort => sync.openConnect!(model, file, abort));
            }}>{t('Check access')}</button>
        </> : <>
            <p><bdi>{file && vaultDisplayName(model, file)}</bdi></p>
            {view.nodes && peer(view.nodes, node, chooseNode, t('Headless node'))}
            {view.members && peer(view.members, member, chooseMember, t('Trusted Member'))}
            {selection?.node && <p>{t('Headless node')} · <bdi>{selection.node.name}</bdi> · <code>{selection.node.key.slice(-10)}</code></p>}
            {selection?.member && <p>{t('Trusted Member')} · <bdi>{selection.member.name}</bdi> · <code>{selection.member.key.slice(-10)}</code></p>}
            {selection?.clientKey && <p>Connect · <code>{selection.clientKey.slice(-10)}</code></p>}
            <p role="status">{view.status}</p>
            {view.invitation && <>
                <BrowserInvitation text={view.invitation} />
                <details>
                    <summary>{t('Invitation')}</summary>
                    <textarea aria-label={t('Invitation')} readOnly value={view.invitation} autoComplete="off" />
                </details>
            </>}
            {view.expires && <p><time>{new Date(view.expires).toLocaleTimeString()}</time></p>}
            {prompt && <div role="group" aria-label={prompt.label}>
                {demoUrl}
                <p><bdi>{prompt.value}</bdi></p>
                <button type="button" class="pill" onClick={() => prompt.answer(false)}>{t('Deny')}</button>
                <button type="button" class="pill" onClick={event => {
                    if (trusted(event)) prompt.answer(true);
                }}>{t('Confirm')}</button>
            </div>}
            {scanningRequest && <ScanConnect signal={signal} valid={isConnectBrowserRequest}
                onCancel={() => setScanning(false)} onScan={text => {
                    setScanning(false);
                    if (!signal.aborted && !document.hidden) void session.current?.run('invite', node, member, text);
                }} />}
            {action === 'invite' && !scanningRequest && <button type="button" class="pill pill--primary"
                disabled={!node || !member} onClick={event => {
                    if (trusted(event) && node && member) setScanning(true);
                }}>{t('Scan browser QR')}</button>}
            {action && !scanningRequest && <button type="button" class="pill" disabled={!node || (action === 'invite' && !member)}
                onClick={event => { if (trusted(event)) void session.current?.run(action, node, member); }}>{buttons[action]}</button>}
            <button type="button" class="pill" onClick={reset}>{t('Close session')}</button>
        </>}
    </section>;
}

export function AutofillPanel(props: Props & Surface & AutofillPanelProps) {
    const [advanced, expand] = useState(false);
    if (props.file) return <DirectPanel {...props} />;
    return <>
        {!advanced && <DirectPanel {...props} />}
        {props.sync.openConnect && <details onToggle={event => expand(event.currentTarget.open)}>
            <summary>{t('One-time fill via Headless (Beta)')}</summary>
            {advanced && <MeshApprovalSettings {...props} />}
        </details>}
    </>;
}
export { AutofillListener } from './autofill-listener';
