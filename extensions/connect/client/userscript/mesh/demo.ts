import { targets } from '../../autofill';
import { betaDemo, betaOrigin, fillDeadline, onDemoPage, requestDemo } from './demo-contract';
import { safeForm, writeLogin } from './safe-form';

declare const GM_info: { injectInto?: string };

// A disposable demo on the trusted Beta page. It has no manager storage,
// private key, KDBX reader, clipboard, network API or cross-site permission.
function install() {
    if (!onDemoPage()) return;
    const notice = document.getElementById('missing');
    if (!notice) return;
    if (typeof GM_info === 'undefined' || GM_info?.injectInto !== 'content') {
        // Report only the failed isolation check. No click handler or port in this world.
        notice.setAttribute('data-connect-blocked', '');
        return;
    }
    const button = document.querySelector<HTMLButtonElement>('#fill');
    if (!button) return;
    button.addEventListener('click', event => {
        if (!event.isTrusted || event.target !== button || !onDemoPage() || button.disabled ||
            !document.hasFocus() || document.hidden) return;
        const user = document.querySelector<HTMLInputElement>('#username');
        const password = document.querySelector<HTMLInputElement>('#password');
        if (!user || !password) return;
        try {
            const target = targets(user);
            if (target.user !== user || target.password !== password) return;
            safeForm(target, betaDemo);
            const { port1, port2 } = new MessageChannel();
            const stop = new AbortController();
            const until = performance.now() + fillDeadline;
            const deadline = Date.now() + fillDeadline;
            const finish = (ok = false) => {
                if (stop.signal.aborted) return;
                stop.abort();
                clearTimeout(timeout);
                observer.disconnect();
                port1.postMessage(ok);
                port1.close();
            };
            function check(account = '', secret = '') {
                if (!onDemoPage() || stop.signal.aborted || performance.now() >= until || Date.now() >= deadline ||
                    !button!.isConnected || user !== document.getElementById('username') ||
                    password !== document.getElementById('password')) throw Error('Stale request');
                safeForm(target, betaDemo, account, secret);
            }
            const timeout = setTimeout(finish, fillDeadline);
            const observer = new MutationObserver(() => {
                try { check(); } catch { finish(); }
            });
            observer.observe(document, { attributes: true, childList: true, subtree: true });
            for (const name of ['pagehide', 'hashchange', 'popstate']) {
                window.addEventListener(name, () => finish(), { signal: stop.signal });
            }
            for (const input of [user, password]) {
                input.addEventListener('input', e => { if (e.isTrusted) finish(); }, { signal: stop.signal });
            }
            port1.onmessageerror = () => finish();
            port1.onmessage = ({ data }) => {
                try {
                    writeLogin(target, data, check);
                    finish(true);
                } catch { finish(); }
            };
            button.disabled = true;
            window.postMessage(requestDemo, betaOrigin, [port2]);
        } catch {
            notice.textContent = 'Leave both original fields empty and try again.';
            notice.hidden = false;
        }
    });
    notice.hidden = true;
}

// A per-script run-at override can start us before the demo has a body.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install, { once: true });
} else {
    install();
}
