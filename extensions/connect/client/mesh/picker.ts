import type { AccountMatch, DiscoverySnapshot } from '@keewebx/connect-sdk/mesh/discovery';
import type { EntryMatch } from '@keewebx/connect-sdk/mesh/query';

type Select = (account: AccountMatch, source: EntryMatch) => void;

function label(tag: 'strong' | 'small' | 'span', prefix: string, value: string) {
    const node = document.createElement(tag);
    const text = document.createElement('bdi');
    text.textContent = value;
    node.append(prefix, text);
    return node;
}

function accountCard(account: AccountMatch, descriptionId?: string) {
    const card = document.createElement('article');
    card.className = 'account';
    const description = document.createElement('div');
    if (descriptionId) description.id = descriptionId;
    const detail = document.createElement('div');
    detail.className = 'account-info';
    detail.append(label('span', '', account.title), label('small', 'Vault · ', account.vaultName));
    description.append(label('strong', '', account.username), detail);
    card.append(description);
    return card;
}

/** Keep original choices and ranking within each group. Only the SDK decides
 * which copies need review. Device reachability never adds a warning here. */
export function groupChoices(accounts: readonly AccountMatch[]) {
    const groups = new Map<AccountMatch['status'], AccountMatch[]>();
    for (const account of accounts) {
        const group = groups.get(account.status);
        if (group) group.push(account);
        else groups.set(account.status, [account]);
    }
    return groups;
}

// Candidate labels stay in the trusted picker. The form bridge gets no directory,
// choice handles or labels. Shadow DOM is UI encapsulation, not origin isolation.
export class LoginPicker {
    private readonly root = document.getElementById('choices')!.attachShadow({ mode: 'closed' });
    private preview?: HTMLDivElement;
    private review?: HTMLButtonElement;

    constructor(private readonly styles = document.querySelector('style, link[rel="stylesheet"]')) {}

    private reset() {
        this.clear();
        if (this.styles) this.root.append(this.styles.cloneNode(true));
    }

    clear() {
        this.review = undefined;
        this.preview = undefined;
        this.root.replaceChildren();
    }

    // Keep the review control in place while results arrive. Partial cards
    // have no selection callbacks, even if a provider appears to be newer.
    private showPreview(accounts: readonly AccountMatch[], reviewAvailable?: () => void) {
        if (!this.preview || !!this.review !== !!reviewAvailable) {
            this.reset();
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
        this.reset();
        let index = 0;
        for (const [kind, accounts] of groupChoices(view.accounts)) {
            const group = document.createElement('div');
            let noticeId = '';
            if (kind === 'unknown') {
                const note = document.createElement('p');
                note.className = 'review-note';
                note.id = 'review-version';
                noticeId = note.id;
                note.textContent = 'KeeWebX can’t tell which copy is newer. Check the login on the device first.';
                group.setAttribute('role', 'group');
                group.setAttribute('aria-labelledby', noticeId);
                group.append(note);
            }
            for (const account of accounts) group.append(this.choice(view, account, select, noticeId, ++index));
            this.root.append(group);
        }
        if (firstChoice && document.hasFocus()) this.root.querySelector<HTMLElement>('button, summary')?.focus();
    }

    private choice(view: DiscoverySnapshot, account: AccountMatch, select: Select, noticeId: string, index: number) {
        const description = 'login-' + index;
        const card = accountCard(account, description);
        if (account.status === 'conflict') {
            const warning = document.createElement('p');
            warning.id = 'conflict-' + index;
            noticeId = warning.id;
            warning.className = 'warning';
            warning.textContent = 'Conflicting versions. Verify this copy before choosing a device.';
            card.append(warning);
        }
        // A device can serve several logins. Keep its actions distinguishable
        // when navigating by keyboard, without exposing labels outside the picker.
        const describedBy = noticeId ? description + ' ' + noticeId : description;
        const button = (row: EntryMatch) => {
            const action = document.createElement('button');
            action.type = 'button';
            action.setAttribute('aria-describedby', describedBy);
            action.append(label('span', account.recommended ? 'Request from ' : 'Use this copy from ', row.provider.name));
            const path = view.sources?.find(source => source.provider.id === row.provider.id)?.path;
            if (path) {
                const connection = label('small', 'Connection · ', path === 'relay' ? 'Relay' : 'Direct');
                connection.className = 'path';
                action.append(connection);
            }
            if (row.vaultName !== account.vaultName) action.append(label('small', 'Vault · ', row.vaultName));
            action.onclick = event => {
                if (event.isTrusted && action.isConnected && !document.hidden && document.hasFocus()) select(account, row);
            };
            return action;
        };
        if (account.recommended) card.append(button(account.recommended));
        const others = account.sources.filter(row => row !== account.recommended);
        if (!account.recommended && others.length === 1) {
            card.append(button(others[0]));
        } else if (others.length) {
            const details = document.createElement('details');
            const summary = document.createElement('summary');
            summary.textContent = account.recommended ? 'Other approval devices' : 'Review devices';
            summary.setAttribute('aria-describedby', describedBy);
            details.append(summary, ...others.map(button));
            card.append(details);
        }
        return card;
    }
}
