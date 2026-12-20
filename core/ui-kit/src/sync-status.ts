/** Shared visual vocabulary for vault indicators and device receipts. */
export const syncStatusIcons = {
    confirmed: 'check',
    syncing: 'sync-alt',
    waiting: 'clock',
    review: 'exclamation-triangle',
    failed: 'exclamation-circle'
} as const;

export type SyncStatus = keyof typeof syncStatusIcons;
