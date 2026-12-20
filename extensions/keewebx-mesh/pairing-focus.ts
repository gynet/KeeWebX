// Only a scanner already showing the comparison code can wait for the user
// to return from another app. The invitation's own expiry remains in force.
const returnWindowMs = 120_000;

export class PairingFocus {
    private comparing = false;
    private until = 0;
    private timer?: ReturnType<typeof setTimeout>;
    private pending?: (allowed: boolean) => void;

    constructor(private expire: () => void) {}

    showCode() { this.comparing = true; }

    get canWait() {
        return this.comparing && (!this.until || Date.now() < this.until);
    }

    hide() {
        if (!this.canWait) return false;
        if (!this.until) {
            this.until = Date.now() + returnWindowMs;
            this.timer = setTimeout(this.expire, returnWindowMs);
        }
        return true;
    }

    // Approval, reads and the replacement decision can each finish while
    // hidden. Keep the return window available until join is released.
    foreground(hidden: boolean, waiting: () => void): Promise<boolean> {
        if (!hidden) {
            this.resume();
            return Promise.resolve(this.canWait);
        }
        if (!this.hide()) return Promise.resolve(false);
        return new Promise(resolve => {
            this.pending = resolve;
            waiting();
        });
    }

    resume() {
        if (!this.until) return;
        if (!this.canWait) return this.expire();
        clearTimeout(this.timer);
        this.until = 0;
        this.pending?.(true);
        this.pending = undefined;
    }

    stop() {
        this.comparing = false;
        clearTimeout(this.timer);
        this.until = 0;
        this.pending?.(false);
        this.pending = undefined;
    }
}
