/** Captured when the user selects Mesh. A later selection cannot revive it. */
export interface SiteGate {
    readonly signal: AbortSignal;
    current(): Promise<boolean>;
}

export async function stillSelected(gate?: SiteGate) {
    // The standalone Sites installer only supports Mesh.
    if (!gate) return true;
    try {
        return !gate.signal.aborted && await gate.current() === true && !gate.signal.aborted;
    } catch {
        return false;
    }
}
