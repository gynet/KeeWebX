import { betaOrigin, onDemoPage, requestDemo } from './demo-contract';
import { DemoTarget } from './demo-target';
import { writeLogin } from './safe-form';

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
        try {
            const target = new DemoTarget(button);
            const { port1, port2 } = new MessageChannel();
            const stop = new AbortController();
            const finish = (ok = false) => {
                if (stop.signal.aborted) return;
                stop.abort();
                clearTimeout(timeout);
                observer.disconnect();
                port1.postMessage(ok);
                port1.close();
            };
            function check(account = '', secret = '') {
                stop.signal.throwIfAborted();
                target.check(account, secret);
            }
            const timeout = setTimeout(finish, target.remaining());
            const observer = new MutationObserver(() => {
                try { check(); } catch { finish(); }
            });
            observer.observe(document, { attributes: true, childList: true, subtree: true });
            for (const name of ['pagehide', 'hashchange', 'popstate']) {
                window.addEventListener(name, () => finish(), { signal: stop.signal });
            }
            for (const input of [target.fields.user!, target.fields.password!]) {
                input.addEventListener('input', e => { if (e.isTrusted) finish(); }, { signal: stop.signal });
            }
            port1.onmessageerror = () => finish();
            port1.onmessage = ({ data, ports, isTrusted }) => {
                try {
                    if (!isTrusted || ports.length) return finish();
                    writeLogin(target.fields, data, check);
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
