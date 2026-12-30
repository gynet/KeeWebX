import { h, type ComponentChildren, type ComponentType } from 'preact';
import {
    dependencyMetadata, resolveDependencies, type ExtensionDependencies, type DependencyResolution
} from 'extension-contract/dependencies';
import { versionString } from 'extension-contract/versions';
import type { AppModel } from 'models/app-model';
import { coreExtensionKinds, defineCoreExtensions, type PackagedExtension } from 'vault/extension-host/registry';

export type { DependencyResolution, ExtensionDependencies };
const panelApiVersion = 1;
const shortcutSections = ['saving', 'security'] as const;
export type ShortcutSection = typeof shortcutSections[number];
interface Shortcut {
    readonly section: ShortcutSection;
    readonly label: string;
}

/** Trusted bundled UI only. Data-only community packages never receive these callbacks. */
export interface PanelContribution<Props extends object, Extension extends PackagedExtension = PackagedExtension> {
    readonly apiVersion: typeof panelApiVersion;
    readonly extension: Extension & ExtensionDependencies;
    /** Optional localized title for the extension directory. Toolbars keep the short name. */
    readonly listingTitle?: string;
    /** Page panels use the same workspace for shortcuts and directory launches. */
    readonly presentation?: 'inline' | 'page';
    readonly icon: string;
    readonly shortcut?: Shortcut;
    describe(model: AppModel): string;
    getSettings(): ComponentType<Props>;
}

function hasText(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

/** Project only the requested host props. Keep the component stable across panel updates. */
export function bindPanel<Context>() {
    return <Props extends object, const Extension extends PackagedExtension>(
        contribution: PanelContribution<Props, Extension>, select: (context: Context) => NoInfer<Props>
    ) => {
        if (contribution.apiVersion !== panelApiVersion) throw Error('Unsupported extension panel API version');
        const { extension, listingTitle, icon, describe, getSettings, shortcut, presentation = 'inline' } = contribution;
        if (!extension || !hasText(extension.id) || !coreExtensionKinds.includes(extension.kind) ||
            !hasText(extension.name) || !hasText(icon) || (listingTitle !== undefined && !hasText(listingTitle)) ||
            (presentation !== 'inline' && presentation !== 'page')) {
            throw Error('Invalid extension panel metadata');
        }
        if (typeof describe !== 'function' || typeof getSettings !== 'function' || typeof select !== 'function') {
            throw Error('Incomplete extension panel callbacks');
        }
        if (shortcut !== undefined && (!hasText(shortcut?.label) || !shortcutSections.includes(shortcut.section))) {
            throw Error('Invalid extension settings shortcut');
        }

        let component: ComponentType<Props> | undefined;
        return Object.freeze({
            ...dependencyMetadata(extension),
            id: extension.id as Extension['id'],
            kind: extension.kind,
            name: extension.name,
            listingTitle: listingTitle ?? extension.name,
            presentation,
            packageVersion: versionString(extension.packageVersion),
            icon, describe,
            shortcut: shortcut && Object.freeze({ ...shortcut }),
            render(context: Context) {
                if (!component) {
                    const resolved = getSettings();
                    if (typeof resolved !== 'function') throw Error(`Invalid settings component for ${extension.id}`);
                    component = resolved;
                }
                return h(component, select(context));
            }
        });
    };
}

interface BoundPanel extends PackagedExtension, ExtensionDependencies {
    readonly presentation: 'inline' | 'page';
    readonly icon: string;
    readonly shortcut?: Shortcut;
    describe(model: AppModel): string;
    render(context: unknown): ComponentChildren;
}

/** Preserve display order and literal route IDs. The lookup table stays private. */
export function createPanelRegistry<const Panels extends readonly BoundPanel[]>(panels: Panels) {
    const entries = defineCoreExtensions([...panels]);
    const index = new Map<string, Panels[number]>();
    for (const panel of entries) index.set(panel.id, panel);
    const initial = resolveDependencies(entries);
    // A paused provider still needs its own settings so users can enable it.
    // Never instantiate a panel whose required providers are unavailable.
    const get = (id: string, graph: DependencyResolution = initial) => {
        const panel = index.get(id);
        if (panel && Object.keys(panel.dependencies ?? {}).every(key => graph.status(id, key) === 'available')) {
            return panel;
        }
    };
    return Object.freeze({
        entries, get,
        resolve: (enabled?: (id: string) => boolean) => enabled ? resolveDependencies(entries, enabled) : initial,
        page(id: string, graph?: DependencyResolution) {
            const panel = get(id, graph);
            return panel?.presentation === 'page' ? panel : undefined;
        }
    });
}
