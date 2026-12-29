import { t } from '../i18n';
import type { OfficialRegistryState } from './official-registry';

export function errorMessage(error: NonNullable<OfficialRegistryState['error']>) {
    switch (error) {
        case 'network': return t('Could not reach the official marketplace. Check your connection and try again.');
        case 'storage': return t('Could not access pack storage in this browser.');
        case 'expired': return t('The catalog has expired. Check for updates to refresh it.');
        case 'withdrawn': return t('This pack was withdrawn from the official marketplace.');
        case 'incompatible': return t('Requires an app update');
        case 'conflict': return t('Could not make this change. Check for updates and try again.');
        default: return t('KeeWebX could not verify the catalog or pack.');
    }
}
