/** Navigation only. The popup owns the request, relay consent and actual key deletion. */
export function setupSettings(signal: AbortSignal, entering: () => void) {
    const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
    const open = button('settings-open');
    const back = button('settings-back');
    const fill = document.getElementById('fill')!;
    const settings = document.getElementById('settings')!;
    const manage = document.getElementById('manage')!;
    const confirmation = document.getElementById('forget-confirm')!;
    const start = button('forget-start');
    const keep = button('forget-cancel');
    const forget = button('forget');
    const trusted = (event: Event) => event.isTrusted && !signal.aborted && !document.hidden && document.hasFocus();

    function confirmForget(show: boolean) {
        start.hidden = show;
        confirmation.hidden = forget.disabled = !show;
    }

    function showFill() {
        confirmForget(false);
        settings.hidden = back.hidden = true;
        fill.hidden = false;
        open.hidden = signal.aborted;
        if (!open.disabled) open.focus();
    }

    function setBusy(busy: boolean) {
        open.disabled = busy || signal.aborted;
        if (open.disabled && !settings.hidden) showFill();
        open.hidden = signal.aborted || !settings.hidden;
    }

    open.addEventListener('click', event => {
        if (!trusted(event) || open.disabled || open.hidden) return;
        // End any in-flight lookup before hiding its controls.
        entering();
        if (signal.aborted || open.disabled) return;
        fill.hidden = open.hidden = true;
        settings.hidden = back.hidden = false;
        back.focus();
    }, { signal });
    back.addEventListener('click', event => {
        if (trusted(event) && !settings.hidden) showFill();
    }, { signal });
    start.addEventListener('click', event => {
        if (!trusted(event) || settings.hidden || manage.hidden || start.hidden) return;
        confirmForget(true);
        keep.focus();
    }, { signal });
    function cancelForget() {
        confirmForget(false);
        start.focus();
    }
    keep.addEventListener('click', event => {
        if (trusted(event) && !confirmation.hidden) cancelForget();
    }, { signal });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.defaultPrevented || settings.hidden || !trusted(event)) return;
        event.preventDefault();
        if (confirmation.hidden) showFill();
        else cancelForget();
    }, { signal });
    signal.addEventListener('abort', () => setBusy(true), { once: true });

    return { setBusy, get active() { return !settings.hidden; } };
}
