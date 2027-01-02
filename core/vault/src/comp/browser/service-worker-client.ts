import { UpdateModel } from 'models/update-model';
import { RuntimeInfo } from 'const/runtime-info';
import { Logger } from 'util/logger';
import { getStorageNamespace } from 'comp/settings/storage-namespace';
import { isLocalHtml } from 'comp/browser/local-html';
import { canRefreshAppShell, canUseAppUpdates } from 'comp/browser/app-update-policy';
import { isShellPage } from './app-update-origin';

const logger = new Logger('service-worker');

const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;
const FOREGROUND_CHECK_INTERVAL = 15 * 60 * 1000;
const UPDATE_ACTIVATION_TIMEOUT = 2500;
const MANUAL_CHECK_TIMEOUT = 15000;
const checks = new WeakMap<ServiceWorkerRegistration, Promise<ServiceWorkerRegistration>>();

// A manual check bypasses the foreground cooldown, but shares any in-flight fetch.
function checkRegistration(registration: ServiceWorkerRegistration) {
    const pending = checks.get(registration);
    if (pending) return pending;
    const request = registration.update().finally(() => {
        if (checks.get(registration) === request) checks.delete(registration);
    });
    checks.set(registration, request);
    return request;
}

let cancelUpdate: (() => void) | undefined;

function supported(): boolean {
    return (
        !isLocalHtml() &&
        'serviceWorker' in navigator &&
        window.isSecureContext &&
        /^https?:$/.test(location.protocol) &&
        !RuntimeInfo.devMode &&
        !getStorageNamespace()
    );
}

const ServiceWorkerClient = {
    registration: null as ServiceWorkerRegistration | null,
    initialized: false,
    documentController: null as ServiceWorker | null,

    init(documentController?: ServiceWorker | null): void {
        if (!supported() || this.initialized) {
            return;
        }
        const scriptURL = new URL('service-worker.js', document.baseURI).href;
        const scope = new URL('.', scriptURL).href;
        // Registration must stay within the same deployment as the startup check.
        if (!isShellPage(location.href, scope)) return;
        this.initialized = true;
        this.documentController = documentController ?? null;
        const matches = (candidate?: ServiceWorkerRegistration | null) =>
            candidate?.scope === scope && [candidate.active, candidate.waiting, candidate.installing]
                .some(worker => worker?.scriptURL === scriptURL) ? candidate : undefined;
        const container = navigator.serviceWorker;
        const register = async () => matches(this.registration) ?? matches(await container.getRegistration(scriptURL)) ??
            container.register(scriptURL, { scope, updateViaCache: 'none' });
        register()
            .then((registration) => {
                this.registration = registration;
                void navigator.serviceWorker.ready.then((ready) => {
                    if (ready.scope === scope) ready.active?.postMessage({ type: 'cache-page', url: location.href });
                }).catch(() => {});
                if (!canRefreshAppShell()) return;
                const changed = () => this.updateReady();
                navigator.serviceWorker.addEventListener('controllerchange', changed);
                this.updateReady();
                const watched = new Set<ServiceWorker>();
                const watchInstalling = () => {
                    const worker = registration.installing;
                    if (!worker || watched.has(worker)) return;
                    watched.add(worker);
                    worker?.addEventListener('statechange', () => {
                        if (worker.state === 'installed' || worker.state === 'activated' || worker.state === 'redundant') {
                            this.updateReady();
                        }
                    });
                };
                registration.addEventListener('updatefound', watchInstalling);
                watchInstalling();
                if (!canUseAppUpdates()) return;
                // A suspended PWA may miss its hourly timer. Coalesce the burst of
                // focus, visibility and network events when it comes back. Only
                // fetch a candidate here. Activation belongs to startup or a click.
                let lastCheck = navigator.onLine === false || document.hidden ? -Infinity : Date.now();
                const check = async () => {
                    if (document.hidden || !canUseAppUpdates() || this.registration !== registration) return;
                    this.updateReady();
                    if (checks.has(registration) || navigator.onLine === false || registration.installing || registration.waiting ||
                        registration.active?.scriptURL !== scriptURL) return;
                    const now = Date.now();
                    if (now >= lastCheck && now - lastCheck < FOREGROUND_CHECK_INTERVAL) return;
                    lastCheck = now;
                    try { await checkRegistration(registration); } catch { /* Keep the current shell on network failure. */ }
                };
                document.addEventListener('visibilitychange', check);
                document.addEventListener('resume', check);
                window.addEventListener('pageshow', check);
                window.addEventListener('focus', check);
                // A real transition through offline invalidates the online
                // throttle. A burst of online/focus events still checks once.
                window.addEventListener('offline', () => { lastCheck = -Infinity; });
                window.addEventListener('online', check);
                setInterval(check, UPDATE_CHECK_INTERVAL);
            })
            .catch((err: unknown) => { this.initialized = false; logger.warn('Registration failed', err); });
    },

    // Check only. A successful fetch does not prove the running shell is current.
    async checkForUpdates(): Promise<'ready' | 'checked' | 'failed'> {
        const registration = this.registration;
        if (!canUseAppUpdates() || document.hidden || !registration) return 'failed';
        const scriptURL = new URL('service-worker.js', document.baseURI).href;
        if (registration.scope !== new URL('.', scriptURL).href || registration.active?.scriptURL !== scriptURL) return 'failed';
        this.updateReady();
        if (UpdateModel.updateStatus === 'ready') return 'ready';
        if (navigator.onLine === false || registration.waiting) return 'failed';
        let timer: ReturnType<typeof setTimeout> | undefined;
        let unwatch: (() => void) | undefined;
        try {
            const request = registration.installing ? undefined : checkRegistration(registration);
            const deadline = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    // Allow an explicit retry even if the worker check never settles.
                    if (request && checks.get(registration) === request) checks.delete(registration);
                    reject();
                }, MANUAL_CHECK_TIMEOUT);
            });
            if (request) await Promise.race([request, deadline]);
            // update() may resolve before the shell has finished downloading.
            // A failed integrity check makes the candidate redundant.
            const candidate = registration.installing;
            if (candidate) {
                if (candidate.scriptURL !== scriptURL) return 'failed';
                const installed = new Promise<void>((resolve, reject) => {
                    const changed = () => {
                        if (candidate.state === 'redundant') reject();
                        else if (candidate.state !== 'installing') resolve();
                    };
                    candidate.addEventListener('statechange', changed);
                    unwatch = () => candidate.removeEventListener('statechange', changed);
                    changed();
                });
                await Promise.race([installed, deadline]);
            }
            if (this.registration !== registration || !canUseAppUpdates()) return 'failed';
            this.updateReady();
            if (UpdateModel.updateStatus === 'ready') return 'ready';
            return registration.waiting ? 'failed' : 'checked';
        } catch {
            return 'failed';
        } finally {
            unwatch?.();
            clearTimeout(timer);
        }
    },

    // Activation may finish after the startup deadline, or while another
    // page owns the vault. Never lose the reload action in that case.
    controllerChanged(scriptURL: string): boolean {
        const current = navigator.serviceWorker.controller;
        return this.documentController?.scriptURL === scriptURL && current?.scriptURL === scriptURL &&
            current !== this.documentController && this.registration?.active === current &&
            this.registration.scope === new URL('.', scriptURL).href;
    },

    updateReady(): void {
        if (!canRefreshAppShell()) { UpdateModel.set({ updateStatus: null }); return; }
        const waiting = this.registration?.waiting;
        const scriptURL = new URL('service-worker.js', document.baseURI).href;
        const ready = this.registration?.scope === new URL('.', scriptURL).href && waiting?.scriptURL === scriptURL &&
            !!navigator.serviceWorker.controller && navigator.serviceWorker.controller !== waiting;
        UpdateModel.set({
            updateStatus: ready || this.controllerChanged(scriptURL) ? 'ready' : null
        });
    },

    // Consent is valid only while the caller remains safe and mounted.
    applyUpdate(canReload: () => boolean = () => true): () => void {
        if (!canRefreshAppShell()) { cancelUpdate?.(); return () => {}; }
        if (cancelUpdate) return cancelUpdate;
        if (document.hidden || !canReload()) return () => {};
        const waiting = this.registration?.waiting;
        const scriptURL = new URL('service-worker.js', document.baseURI).href;
        if (!waiting && this.controllerChanged(scriptURL)) {
            location.reload();
            return () => {};
        }
        if (!waiting || waiting.scriptURL !== scriptURL || this.registration?.scope !== new URL('.', scriptURL).href) {
            this.updateReady();
            return () => {};
        }
        const container = navigator.serviceWorker;
        const deadline = Date.now() + UPDATE_ACTIVATION_TIMEOUT;
        const cancel = () => {
            clearTimeout(timer);
            container.removeEventListener('controllerchange', controlled);
            waiting.removeEventListener('statechange', changed);
            window.removeEventListener('pagehide', cancel);
            document.removeEventListener('visibilitychange', cancel);
            window.removeEventListener('pointerdown', cancel, true);
            window.removeEventListener('keydown', cancel, true);
            window.removeEventListener('drop', cancel, true);
            if (cancelUpdate === cancel) cancelUpdate = undefined;
        };
        const controlled = () => {
            if (!canRefreshAppShell() || document.hidden || !canReload() || Date.now() >= deadline) { cancel(); return; }
            if (container.controller !== waiting) return;
            cancel();
            location.reload();
        };
        const changed = () => { if (waiting.state === 'redundant') cancel(); };
        const timer = setTimeout(cancel, UPDATE_ACTIVATION_TIMEOUT);
        cancelUpdate = cancel;
        container.addEventListener('controllerchange', controlled);
        waiting.addEventListener('statechange', changed);
        window.addEventListener('pagehide', cancel);
        // A file picker or a new interaction can begin before its view mounts.
        document.addEventListener('visibilitychange', cancel);
        window.addEventListener('pointerdown', cancel, true);
        window.addEventListener('keydown', cancel, true);
        window.addEventListener('drop', cancel, true);
        try { waiting.postMessage({ type: 'skip-waiting' }); } catch { cancel(); }
        return cancel;
    }
};

export { ServiceWorkerClient };
