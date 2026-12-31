import { targets } from '../../autofill';
import { betaDemo, fillDeadline, onDemoPage } from './demo-contract';
import { safeForm } from './safe-form';

// The trusted demo and the content script independently bind the click to the
// original document, button, form and inputs. No target comes from a message.
export class DemoTarget {
    readonly fields;
    private readonly page = document;
    private readonly started = Date.now();
    private readonly tick = performance.now();

    constructor(private readonly button: HTMLButtonElement) {
        const user = document.querySelector<HTMLInputElement>('#username');
        if (!user) throw Error('Missing form');
        this.fields = targets(user);
        this.check();
    }

    remaining() {
        const wall = Date.now() - this.started;
        const elapsed = performance.now() - this.tick;
        if (wall < 0 || elapsed < 0) return 0;
        return Math.max(0, Math.ceil(fillDeadline - Math.max(wall, elapsed)));
    }

    check(account = '', secret = '') {
        const { user, password } = this.fields;
        if (!this.remaining() || !onDemoPage() || this.page !== document ||
            !this.button.isConnected || this.button !== document.getElementById('fill') ||
            !user || user.type !== 'text' || user !== document.getElementById('username') ||
            !password || password.type !== 'password' || password !== document.getElementById('password') ||
            document.querySelectorAll('#fill, #username, #password').length !== 3) {
            throw Error('Stale form');
        }
        safeForm(this.fields, betaDemo, account, secret);
    }
}
