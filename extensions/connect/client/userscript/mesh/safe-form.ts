import { assertTargets, fill, type Targets } from '../../autofill';
import type { FormIssue } from './site-contract';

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

function exposed(input: HTMLElement) {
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
    // A small badge can obscure one sample on an otherwise exposed field.
    // Require coverage across the width, including both sides of the field.
    let misses = 0;
    for (let i = 1; i <= 9; i++) {
        const hit = document.elementFromPoint(left + (right - left) * i / 10, (top + bottom) / 2);
        if (hit !== input && ++misses > 1) return false;
    }
    return true;
}

export class SiteFormError extends Error {
    constructor(readonly issue: FormIssue) { super(issue); }
}

const destinations = new WeakMap<Targets, string>();

// A script-driven login has no native destination to inspect. Accept only
// one recognizable sign-in panel, and never click its button. The approved
// HTTPS origin will be able to read the filled fields, as with a native form.
const panels = new WeakMap<Targets, { root: HTMLElement; button: HTMLButtonElement }>();

function checkPanel(target: Targets, account: HTMLInputElement, secret: HTMLInputElement) {
    const identity = (field: HTMLInputElement, token: string, names: RegExp) =>
        field.autocomplete.toLowerCase().split(/\s+/).includes(token) || names.test(field.id) || names.test(field.name);
    if (!identity(account, 'username', /^(?:username|user[-_]name|email|login)$/i) ||
        !identity(secret, 'current-password', /^(?:password|passwd|current[-_]password)$/i) ||
        account.closest('form') || secret.closest('form') || document.querySelector('base[target]') ||
        new URL(document.baseURI).origin !== location.origin) throw new SiteFormError('no-form');

    let root = secret.parentElement;
    while (root && root !== document.body && (!root.contains(account) || !root.querySelector('button'))) {
        root = root.parentElement;
    }
    if (!root || root === document.body || root === document.documentElement) throw new SiteFormError('no-form');
    if (root.querySelector('form,[form],[formaction],[formmethod],[formtarget],[formenctype]')) {
        throw new SiteFormError('form-destination');
    }
    // No ambiguous account, recovery, registration or second submit control.
    const fields = root.querySelectorAll('input:not([type=checkbox i]):not([type=hidden i]),textarea,select,[contenteditable]');
    // Some sites render a consent checkbox as a button paired with a hidden
    // checkbox input. Neither is an action for Connect to touch.
    const buttons = root.querySelectorAll<HTMLButtonElement>('button:not([type="button" i][role="checkbox"])');
    const button = buttons[0];
    if (fields.length !== 2 || fields[0] !== account || fields[1] !== secret || buttons.length !== 1 ||
        button.form || button.matches(':disabled') || button.closest('[inert],[aria-hidden="true"]') ||
        !(secret.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING) ||
        !/^(?:sign\s*in|log\s*in|登\s*[录錄入])$/iu.test(button.innerText.trim()) || !exposed(button)) {
        throw new SiteFormError('no-form');
    }
    const previous = panels.get(target);
    if (previous && (previous.root !== root || previous.button !== button)) throw new SiteFormError('no-form');
    if (!previous) panels.set(target, { root, button });
}

/** Pin one top-level login form through approval and both writes. The
 * pairing popup can own focus while the original form remains in place. */
export function siteForm(target: Targets, page: string, user = '', password = '') {
    assertTargets(target);
    const { user: account, password: secret, userForm: form } = target;
    const url = new URL(page);
    if (window !== window.top || !window.isSecureContext || location.href !== page || document.URL !== page ||
        url.protocol !== 'https:' || url.username || url.password || url.origin !== window.origin ||
        !account || !secret || account === secret || account.type === 'password' || secret.type !== 'password' ||
        form !== target.passwordForm || (form && (!form.contains(account) || !form.contains(secret))) ||
        !(account.compareDocumentPosition(secret) & Node.DOCUMENT_POSITION_FOLLOWING)) throw new SiteFormError('no-form');
    if (account.value !== user || secret.value !== password) throw new SiteFormError('form-filled');
    if (!exposed(account) || !exposed(secret)) throw new SiteFormError('form-covered');
    for (const input of document.querySelectorAll<HTMLInputElement>('input[type="password" i]')) {
        if (input === secret) continue;
        // Ignore only a separate, unrendered form. An extra password in
        // this form (even hidden or externally associated) is ambiguous.
        if (input.form && input.form !== form && !input.getClientRects().length &&
            !input.form.getClientRects().length) continue;
        throw new SiteFormError('form-multiple');
    }

    if (!form) return checkPanel(target, account, secret);

    // Named controls can shadow form.action, form.method and form.elements.
    if (form.getAttribute('method')?.toLowerCase() !== 'post') throw new SiteFormError('form-method');
    const action = new URL(form.getAttribute('action') || page, document.baseURI);
    const destination = form.getAttribute('target');
    if (action.protocol !== 'https:' || action.origin !== url.origin || action.username || action.password ||
        (destination && destination !== '_self') ||
        document.querySelector('base[target]') || (destinations.has(target) && destinations.get(target) !== action.href)) {
        throw new SiteFormError('form-destination');
    }
    try { checkSubmitters(form); }
    catch { throw new SiteFormError('form-destination'); }
    for (const input of document.querySelectorAll<HTMLInputElement>('input[autocomplete]')) {
        if (input.form === form && /(?:^|\s)(?:new-password|one-time-code)(?:\s|$)/i.test(input.getAttribute('autocomplete')!)) {
            throw new SiteFormError('form-purpose');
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
