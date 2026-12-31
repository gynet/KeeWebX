import { assertTargets, fill, type Targets } from '../../autofill';

export function safeForm(target: Targets, page: string, user = '', password = '') {
    assertTargets(target);
    const form = target.userForm;
    if (window !== window.top || location.href !== page || !target.user || !target.password ||
        target.user.value !== user || target.password.value !== password || !form || form !== target.passwordForm ||
        form.action !== page || form.method !== 'post' || (form.target !== '' && form.target !== '_self') ||
        document.querySelector('base[target]')) throw Error('Login form changed');
    // A submitter can override the form even outside it via form="...".
    // HTMLFormElement.elements notably omits input[type=image].
    for (const control of document.querySelectorAll('[formaction],[formmethod],[formtarget],[formenctype]')) {
        if ((control instanceof HTMLButtonElement || control instanceof HTMLInputElement) && control.form === form) {
            throw Error('Submit destination changed');
        }
    }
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
