import { useCallback, useState } from 'preact/hooks';
import type { FileModel } from 'models/file-model';
import { Icon } from 'ui-kit/mark';
import type { SyncIndicator } from './extension-host/sync-contribution';
import { syncStatusIcons } from 'ui-kit/sync-status';

/** One provider subscription per open file, including in the combined view.
 * Only the compact presentation is shared with the navigation controls. */
export function useVaultIndicators() {
    const [items, setItems] = useState(() => new Map<FileModel, SyncIndicator>());
    const update = useCallback((file: FileModel, indicator: SyncIndicator | undefined) => {
        setItems(previous => {
            const current = previous.get(file);
            if (current?.status === indicator?.status && current?.label === indicator?.label) return previous;
            const next = new Map(previous);
            if (indicator) next.set(file, indicator);
            else next.delete(file);
            return next;
        });
    }, []);

    function render(file: FileModel) {
        const item = items.get(file);
        return item && <span class="vault-sync-indicator" role="img" data-status={item.status}
            aria-label={item.label} title={item.label}>
            <Icon name={syncStatusIcons[item.status]} size={16} />
        </span>;
    }
    return { render, update };
}
