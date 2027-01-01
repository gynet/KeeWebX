// Lock only after verifying the private form port. The lock belongs to the
// picker origin. A second site may never navigate or inherit the first picker.
export function claimPicker(signal: AbortSignal, locks = navigator.locks): Promise<boolean> {
    return new Promise((resolve, reject) => {
        void locks.request('keewebx-connect-sites-picker', { ifAvailable: true }, lock => {
            if (!lock || signal.aborted) return resolve(false);
            return new Promise<void>(release => {
                signal.addEventListener('abort', () => release(), { once: true });
                resolve(true);
            });
        }).catch(reject);
    });
}
