import { normalizeTurnUrl } from '@keewebx/p2p/transport';

// A static host may suggest an address. It cannot grant TURN access, alter
// discovery settings or supply a username or password through this field.
export function suggestedTurnUrl(value: string | null | undefined): string {
    if (!value) return '';
    try { return normalizeTurnUrl(value.trim()); }
    catch { return ''; }
}
