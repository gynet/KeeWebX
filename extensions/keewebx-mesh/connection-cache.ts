// A short window for UI remounts, foreground changes and reconnect hints.
// A cached path cannot establish presence, grant TURN or confirm a backup.
export const connectionCacheMs = 5000;
export type ConnectionPath = 'direct' | 'relay';
export type PathHint = { path: ConnectionPath; at: number };
