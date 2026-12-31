import { ConnectDiscovery, type DiscoverySnapshot, type PairedDirectory } from '../../shared/connect/src/mesh/discovery';
import type { ClientNetwork, ConnectProfile } from '../../shared/connect/src/mesh/client';
import { betaOrigin, onDemoPage } from '../../extensions/connect/client/userscript/mesh/demo-contract';
import { LookupPresence } from './provider-selection';

interface Search {
    signal: AbortSignal;
    current(): boolean;
    deliver(fields: { username: string; password: string }, active: AbortSignal): void;
    change(view: DiscoverySnapshot, discovery: ConnectDiscovery): void;
    unavailable(): void;
}

interface Monitor {
    stop: AbortController;
    discovery: ConnectDiscovery;
    search?: Search;
    started: boolean;
    expiry?: ReturnType<typeof setTimeout>;
}

/** The page may wait for a signed capability, but only the trusted form click
 * supplies a search, a delivery callback and a deadline. Never reuse a query. */
export class OnlineDevices {
    private readonly summary = document.getElementById('online-summary')!;
    private readonly list = document.getElementById('online-devices')!;
    private readonly retry = document.getElementById('retry-online') as HTMLButtonElement;
    private readonly presence = new LookupPresence();
    private monitor?: Monitor;

    constructor(private readonly context: {
        channel: ClientNetwork; profile: ConnectProfile; signal: AbortSignal; directory: PairedDirectory;
    }) {
        const { signal } = context;
        this.retry.addEventListener('click', event => {
            if (event.isTrusted && document.hasFocus() && !this.retry.disabled) this.check(true);
        }, { signal });
        signal.addEventListener('abort', () => this.close(), { once: true });
        document.addEventListener('visibilitychange', () => {
            // A user can switch tabs to approve a selection. The trusted
            // request keeps its original form binding and deadline.
            if (this.monitor?.started) return;
            if (document.hidden) this.close();
            else this.check(true);
        }, { signal });
    }

    private render(view?: DiscoverySnapshot) {
        let online = 0, checking = 0;
        const rows = (view?.sources ?? []).map(source => {
            const row = document.createElement('li');
            const name = document.createElement('bdi');
            name.textContent = source.provider.name;
            const status = document.createElement('span');
            if (source.online) {
                online++;
                row.dataset.status = 'online';
                this.presence.answered(source.provider.id);
                status.textContent = source.path === 'relay' ? 'Online · Relay' : 'Online';
            } else if (source.status === 'pending') {
                checking++;
                status.textContent = 'Checking…';
            } else status.textContent = source.status === 'skipped' ? 'Retry later' : 'Not confirmed';
            row.append(name, status);
            return row;
        });
        this.list.replaceChildren(...rows);
        this.summary.textContent = view ? online + ' online' + (checking ? ' · ' + checking + ' checking' : '') :
            'Check again';
    }

    close() {
        const monitor = this.monitor;
        if (!monitor) return;
        this.monitor = undefined;
        clearTimeout(monitor.expiry);
        monitor.stop.abort();
        this.retry.disabled = false;
        this.render();
        if (monitor.search && !monitor.search.signal.aborted) monitor.search.unavailable();
    }

    directoryChanged() {
        this.monitor?.discovery.directoryChanged();
    }

    check(force = false) {
        const { channel, profile, directory, signal } = this.context;
        if (signal.aborted || document.hidden || !onDemoPage() || this.monitor?.search ||
            !document.getElementById('switch-device')!.hidden) return;
        if (force) this.presence.clear();
        const current = this.monitor?.discovery.snapshot.sources;
        if (current?.length && current.every(s => s.online || s.status === 'pending')) return;
        if (this.monitor && current?.some(s => s.online || s.status === 'pending')) {
            this.monitor.discovery.prepare();
            return;
        }
        this.close();
        const stop = new AbortController();
        const monitor: Monitor = {
            stop, started: false,
            discovery: new ConnectDiscovery({
                ...channel, profile, providers: directory, signal: stop.signal, origin: betaOrigin,
                presence: this.presence, silentMs: 6000, lifetimeMs: 75_000,
                current: () => !signal.aborted && onDemoPage() &&
                    (monitor.search ? monitor.search.current() : !document.hidden),
                async deliver(fields, active) {
                    active.throwIfAborted();
                    if (monitor.started && monitor.search?.current()) monitor.search.deliver(fields, active);
                },
                onChange: view => this.update(monitor, view)
            })
        };
        this.monitor = monitor;
        monitor.expiry = setTimeout(() => this.close(), 25_000);
        monitor.discovery.prepare();
    }

    search(request: Search) {
        if (!this.monitor || !this.monitor.discovery.snapshot.sources.some(s => s.online || s.status === 'pending')) {
            this.check();
        }
        const monitor = this.monitor;
        if (!monitor || monitor.search || !request.current()) return request.unavailable();
        this.retry.disabled = true;
        monitor.search = request;
        clearTimeout(monitor.expiry);
        request.signal.addEventListener('abort', () => {
            if (this.monitor === monitor) this.close();
        }, { once: true });
        this.update(monitor, monitor.discovery.snapshot);
    }

    private update(monitor: Monitor, view: DiscoverySnapshot) {
        if (monitor !== this.monitor) return;
        const { search, discovery } = monitor;
        if (monitor.started) {
            if (view.sources.length) this.render(view);
            search?.change(view, discovery);
            return;
        }
        this.render(view);
        if (!search) return;
        if (document.hidden || !search.current()) return search.unavailable();
        if (view.sources.some(s => s.online)) {
            monitor.started = true;
            try { discovery.searchOnline(); }
            catch { search.unavailable(); }
        } else if (!view.checking) search.change(view, discovery);
    }
}
