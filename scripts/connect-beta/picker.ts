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
    if (view.checking) {
        const pending = view.sources.filter(s => s.status === 'pending').length;
        if (!pending) return 'Checking the device list…';
        return `Checking devices for logins… ${view.sources.length - pending}/${view.sources.length} checked. Approval comes after you choose a login.`;
    }
    const partial = view.sources.some(s => s.status === 'timeout') ? ' Some devices timed out.' :
        view.sources.some(s => s.status !== 'ready') ? ' Some devices did not respond.' : '';
    if (view.accounts.length) return 'Choose a login.' + partial;
    if (!view.sources.some(s => s.status === 'ready')) {
        return 'No device available for account selection. No approval was requested. Keep KeeWebX open and unlocked. Check Allow Autofill and, for older access, Allow account suggestions.' + partial;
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

// Candidate labels stay in the trusted picker. The form bridge gets no directory,
// choice handles or labels. Shadow DOM is UI encapsulation, not origin isolation.
export class LoginPicker {
    private readonly root = document.getElementById('choices')!.attachShadow({ mode: 'closed' });

    clear() { this.root.replaceChildren(); }

    render(view: DiscoverySnapshot, select: Select) {
        this.clear();
        if (view.checking || !view.accounts.length) return;
        this.root.append(document.querySelector('style')!.cloneNode(true));
        for (const account of view.accounts) {
            const card = document.createElement('article');
            card.className = 'account';
            card.append(label('strong', '', account.username), label('span', '', account.title),
                label('small', 'Vault · ', account.vaultName));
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
                const path = view.sources.find(source => source.provider.id === row.provider.id)?.path;
                if (path) action.append(label('small', 'Connection · ', path === 'relay' ? 'Relay' : 'Direct'));
                if (row.vaultName !== account.vaultName) action.append(label('small', 'Vault · ', row.vaultName));
                action.onclick = event => {
                    if (event.isTrusted && action.isConnected && !document.hidden && document.hasFocus()) select(account, row);
                };
                return action;
            };
            if (account.recommended) card.append(button(account.recommended));
            const others = account.sources.filter(row => row !== account.recommended);
            if (others.length) {
                const details = document.createElement('details');
                const summary = document.createElement('summary');
                summary.textContent = account.recommended ? 'Other approval devices' : 'Review devices';
                details.append(summary, ...others.map(button));
                card.append(details);
            }
            this.root.append(card);
        }
        if (document.hasFocus()) this.root.querySelector<HTMLElement>('button, summary')?.focus();
    }
}
