export interface ReloadSnapshot { standalone: boolean; openVaults: boolean; drafts: boolean; phase: string; epoch: number }
export function reloadAllowed(state: ReloadSnapshot): boolean {
    return state.standalone && !state.openVaults && !state.drafts && (state.phase === 'open' || state.phase === 'closed');
}
/** Confirmation can run application callbacks; recheck both access and mounted state afterward. */
export function requestStandaloneReload(read: () => ReloadSnapshot, current: () => boolean, confirm: () => boolean, reload: (stillAllowed: () => boolean) => void): void {
    const before = read();
    if (!current() || !reloadAllowed(before) || !confirm()) return;
    const stillAllowed = () => {
        const after = read();
        return current() && reloadAllowed(after) && before.epoch === after.epoch;
    };
    if (stillAllowed()) reload(stillAllowed);
}
