import type { AccountMatch, DiscoverySnapshot } from '../../shared/connect/src/mesh/discovery';
import type { EntryMatch } from '../../shared/connect/src/mesh/query';

type Select = (account: AccountMatch, source: EntryMatch) => void;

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
    const retry = skipped ? ' Use Refresh devices to retry skipped devices.' : '';
    const partial = ready < view.sources.length ? ` ${counts}.${retry}` : '';
    if (view.accounts.length) return 'Choose a login.' + partial;
    if (!ready) {
        if (!view.sources.length) return 'No device available. Refresh the list under “Missing a device?”';
        return 'No device available for account selection. Keep KeeWebX open and unlocked, then retry the device check. No approval was requested.' + partial;
    }
    return 'No matching login shared. Check the full test URL including the path, then save and unlock the vault.' + partial;
}

function label(tag: 'strong' | 'small' | 'span', prefix: string, value: string) {
    const node = document.createElement(tag);
    const text = document.createElement('bdi');
    text.textContent = value;
    node.append(prefix, text);
    return node;
}

function accountCard(account: AccountMatch) {
    const card = document.createElement('article');
    card.className = 'account';
    card.append(label('strong', '', account.username), label('span', '', account.title),
        label('small', 'Vault · ', account.vaultName));
    return card;
}

// Candidate labels stay in the trusted picker. The form bridge gets no directory,
// choice handles or labels. Shadow DOM is UI encapsulation, not origin isolation.
export class LoginPicker {
    private readonly root = document.getElementById('choices')!.attachShadow({ mode: 'closed' });
    private preview?: HTMLDivElement;
    private review?: HTMLButtonElement;

    clear() {
        this.review = undefined;
        this.preview = undefined;
        this.root.replaceChildren();
    }

    // Keep the review control in place while results arrive. Partial cards
    // have no selection callbacks, even if a provider appears to be newer.
    private showPreview(accounts: readonly AccountMatch[], reviewAvailable?: () => void) {
        if (!this.preview || !!this.review !== !!reviewAvailable) {
            this.clear();
            this.root.append(document.querySelector('style')!.cloneNode(true));
            if (reviewAvailable) {
                const warning = document.createElement('p');
                warning.id = 'review-warning';
                warning.className = 'warning';
                warning.textContent = 'Reviewing now stops the search. You may miss changes on other devices.';
                const action = this.review = document.createElement('button');
                action.type = 'button';
                action.textContent = 'Review available logins';
                action.setAttribute('aria-describedby', warning.id);
                this.root.append(warning, action);
            }
            this.preview = document.createElement('div');
            this.root.append(this.preview);
        }
        const action = this.review;
        if (action && reviewAvailable) action.onclick = event => {
            if (!event.isTrusted || action !== this.review || action.disabled || !action.isConnected ||
                document.hidden || !document.hasFocus()) return;
            action.disabled = true;
            reviewAvailable();
        };
        this.preview.replaceChildren(...accounts.map(account => {
            const card = accountCard(account);
            for (const row of account.sources) {
                card.append(label('small', 'Device · ', row.provider.name));
                if (row.vaultName !== account.vaultName) card.append(label('small', 'Vault · ', row.vaultName));
            }
            return card;
        }));
    }

    render(view: DiscoverySnapshot, select: Select, reviewAvailable?: () => void) {
        if (!view.accounts.length) return this.clear();
        if (view.checking) return this.showPreview(view.accounts, reviewAvailable);
        const firstChoice = !!this.preview || !this.root.hasChildNodes();
        this.clear();
        this.root.append(document.querySelector('style')!.cloneNode(true));
        for (const account of view.accounts) {
            const card = accountCard(account);
            if (!account.recommended) {
                const warning = document.createElement('p');
                warning.className = 'warning';
                warning.textContent = account.status === 'conflict'
                    ? 'Conflicting versions. Verify this copy before choosing a device.'
                    : 'Latest version unknown. Check the copy on the device first.';
                card.append(warning);
            }
            const button = (row: EntryMatch) => {
                const action = document.createElement('button');
                action.type = 'button';
                action.append(label('span', account.recommended ? 'Request from ' : 'Use this copy from ', row.provider.name));
                const path = view.sources?.find(source => source.provider.id === row.provider.id)?.path;
                if (path) action.append(label('small', 'Connection · ', path === 'relay' ? 'Relay' : 'Direct'));
                if (row.vaultName !== account.vaultName) action.append(label('small', 'Vault · ', row.vaultName));
                action.onclick = event => {
                    if (event.isTrusted && action.isConnected && !document.hidden && document.hasFocus()) select(account, row);
                };
                return action;
            };
            if (account.recommended) card.append(button(account.recommended));
            const others = account.sources.filter(row => row !== account.recommended);
            if (!account.recommended && others.length === 1) {
                // Keep the warning and explicit choice together, even with just one reachable copy.
                card.append(button(others[0]));
            } else if (others.length) {
                const details = document.createElement('details');
                const summary = document.createElement('summary');
                summary.textContent = account.recommended ? 'Other approval devices' : 'Review devices';
                details.append(summary, ...others.map(button));
                card.append(details);
            }
            this.root.append(card);
        }
        if (firstChoice && document.hasFocus()) this.root.querySelector<HTMLElement>('button, summary')?.focus();
    }
}
