// Keep DOM/WebRTC types scoped to the adapter's own TypeScript project.
import type { PairTransport } from '../transport';
export declare const headlessTransport: PairTransport;
export declare function createHeadlessTransport(onRelay: () => void, onDirect?: () => void,
    onDiscovery?: (event: 'rate_limited' | 'refresh' | 'subscribed' | 'accepted' | 'rejected' |
        'silent' | 'opened' | 'closed', relay: number) => void): PairTransport;
