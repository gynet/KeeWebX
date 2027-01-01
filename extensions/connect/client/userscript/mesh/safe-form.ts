import { assertTargets, fill, type Targets } from '../../autofill';

export function safeForm(target: Targets, page: string, user = '', password = '') {
    assertTargets(target);
    const form = target.userForm;
    if (window !== window.top || location.href !== page || !target.user || !target.password ||
        target.user.value !== user || target.password.value !== password || !form || form !== target.passwordForm ||
        form.action !== page || form.method !== 'post' || (form.target !== '' && form.target !== '_self') ||
        document.querySelector('base[target]')) throw Error('Login form changed');
    checkSubmitters(form);
}

function checkSubmitters(form: HTMLFormElement) {
    // A submitter can override the form even outside it via form="...".
    // HTMLFormElement.elements notably omits input[type=image].
    for (const control of document.querySelectorAll('[formaction],[formmethod],[formtarget],[formenctype]')) {
        if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && control.form === form) {
            throw Error('Submit destination changed');
        }
    }
}

function exposed(input: HTMLInputElement) {
    const rect = input.getBoundingClientRect();
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    if (right - left < Math.max(8, rect.width / 2) || bottom - top < Math.max(8, rect.height / 2)) return false;
    let opacity = 1;
    for (let node: HTMLElement | null = input; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        opacity *= Number(style.opacity);
        if (node.hidden || style.visibility !== 'visible' || opacity < 0.1 || style.filter.includes('opacity(')) return false;
    }
    // A visible box can still be covered by another control or a dialog.
    return [0.25, 0.5, 0.75].every(x =>
        document.elementFromPoint(left + (right - left) * x, (top + bottom) / 2) === input);
}

const destinations = new WeakMap<Targets, string>();

/** Pin one top-level login form through approval and both writes. The
 * pairing popup can own focus while the original form remains in place. */
export function siteForm(target: Targets, page: string, user = '', password = '') {
    assertTargets(target);
    const { user: account, password: secret, userForm: form } = target;
    const url = new URL(page);
    if (window !== window.top || !window.isSecureContext || location.href !== page || document.URL !== page ||
        url.protocol !== 'https:' || url.username || url.password || url.origin !== window.origin ||
        !account || !secret || account === secret || account.type === 'password' || secret.type !== 'password' ||
        !form || form !== target.passwordForm || !form.contains(account) || !form.contains(secret) ||
        !(account.compareDocumentPosition(secret) & Node.DOCUMENT_POSITION_FOLLOWING) ||
        account.value !== user || secret.value !== password || !exposed(account) || !exposed(secret) ||
        document.querySelectorAll('input[type="password" i]').length !== 1) throw Error('Login form changed');

    // Named controls can shadow form.action, form.method and form.elements.
    const action = new URL(form.getAttribute('action') || page, document.baseURI);
    const destination = form.getAttribute('target');
    if (action.protocol !== 'https:' || action.origin !== url.origin || action.username || action.password ||
        form.getAttribute('method')?.toLowerCase() !== 'post' || (destination && destination !== '_self') ||
        document.querySelector('base[target]') || (destinations.has(target) && destinations.get(target) !== action.href)) {
        throw Error('Submit destination changed');
    }
    checkSubmitters(form);
    for (const input of document.querySelectorAll<HTMLInputElement>('input[autocomplete]')) {
        if (input.form === form && /(?:^|\s)(?:new-password|one-time-code)(?:\s|$)/i.test(input.getAttribute('autocomplete')!)) {
            throw Error('Not a login form');
        }
    }
    destinations.set(target, action.href);
}

export function writeLogin(target: Targets, data: unknown, check: (user: string, password?: string) => void) {
    const result = data as { username?: unknown; password?: unknown } | null;
    if (!result || typeof result.username !== 'string' || typeof result.password !== 'string' ||
        result.username.length > 2048 || !result.password.length || result.password.length > 8192 ||
        /[\r\n]/.test(result.username) || /[\r\n]/.test(result.password) ||
        Object.keys(result).length !== 2) throw Error('Invalid login reply');
    let writes = 0;
    try {
        const user = result.username;
        fill(target, { user, password: result.password }, () => {
            // Input/change handlers can synchronously change the account,
            // action, target, submitter or either field between writes.
            check(writes === 0 ? '' : user);
            writes++;
        }, { includeEventData: false });
        check(user, result.password);
    } catch (error) {
        // Undo only our unchanged writes. Never clear a replacement
        // field or an account the user or site has since entered.
        const { user, password } = target;
        if (writes === 2 && password?.value === result.password) password.value = '';
        if (writes && user?.value === result.username) user.value = '';
        throw error;
    }
}
