import { providerLink, sendDirectDirectory, type ConnectLink, type DirectFillProvider } from '@keewebx/connect-sdk/mesh/provider';

interface ChannelHost extends Pick<DirectFillProvider, 'network' | 'transport'> {
    verify(): Promise<void>;
}

interface DirectoryHost extends ChannelHost, Pick<DirectFillProvider, 'signal' | 'identity'> {
    readonly owner: boolean;
    readonly clients: readonly ConnectLink[];
    readonly providers: readonly string[];
    updateProviders(admission: string, routes: ReadonlyMap<string, string>, current: () => boolean): Promise<readonly string[]>;
}

export async function directoryRoutes(host: Pick<DirectoryHost, 'providers'>, link: ConnectLink) {
    const routes = new Map<string, string>();
    for (const key of host.providers) routes.set(key, (await providerLink(link, key)).secret);
    return routes;
}

// Keep the SDK's signed, single-use exchange and its deadline. A buffered
// transport must also recheck local policy at actual dispatch, including
// presence replies and the final receipt on a direct fill.
export function guardedChannel(host: ChannelHost, current: () => boolean) {
    const transport: ChannelHost['transport'] = {
        discovery: host.transport.discovery,
        open(...args) {
            if (!current()) throw Error('Connect inactive');
            const channel = host.transport.open(...args);
            return {
                get retireOffers() { return channel.retireOffers; },
                get pendingLocalOffer() { return channel.pendingLocalOffer; },
                close: () => channel.close(),
                send(frame, bytes, authorize) {
                    return channel.send(frame, bytes, async () => {
                        if (!current()) throw Error('Connect inactive');
                        await host.verify();
                        await authorize?.();
                        if (!current()) throw Error('Connect inactive');
                    });
                }
            };
        }
    };
    return { network: host.network, transport };
}

const cooldown = () => new Promise<void>(resolve => setTimeout(resolve, 1200));

/** A paired browser can refresh on its own. This channel only sends keys,
 * independently of fill requests, the permission panel and any open vault. */
export async function serveDirectories(host: DirectoryHost, signal: AbortSignal, visible: () => boolean) {
    if (!host.owner) return;
    const current = () => !signal.aborted && !host.signal.aborted && visible();
    const channel = guardedChannel(host, current);
    async function listen(link: ConnectLink, providers: readonly string[]) {
        while (current()) {
            try {
                await host.verify();
                if (!current()) return;
                await sendDirectDirectory(channel, host.identity, link, providers, signal);
            } catch { /* A stale host closes on invalidation. Never echo transport details. */ }
            if (current()) await cooldown();
        }
    }
    // Prepare one registration at a time. A newly signed member can cause
    // one commit, which invalidates this host and starts a fresh snapshot.
    for (const link of host.clients) {
        while (current()) {
            try {
                const routes = await directoryRoutes(host, link);
                if (!current()) return;
                const providers = await host.updateProviders(link.admission, routes, current);
                if (!current()) return;
                void listen(link, providers);
                break;
            } catch {
                if (current()) await cooldown();
            }
        }
    }
}
