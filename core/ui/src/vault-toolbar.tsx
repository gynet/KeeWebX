import type { ComponentChildren } from 'preact';
import { Icon } from 'ui-kit/mark';
import { t } from './i18n';
import { EntryActions } from './entry-actions';
import { SidebarPanelIcon } from './sidebar-collapse';
import type { useVaultToolbar } from './use-vault-toolbar';

interface ToolbarProps {
    toolbar: ReturnType<typeof useVaultToolbar>;
    mobile: boolean;
    narrow: boolean;
    autoSave: boolean;
    navigationOpen: boolean;
    toggleNavigation(): void;
    closeNavigation(): void;
    onOpenAnother?(): void;
    onGenerator?(): void;
    onMesh?(trigger: HTMLButtonElement): void;
    onSettings?(trigger?: HTMLButtonElement): void;
    onLock(): void;
    children: ComponentChildren;
}

export function VaultToolbar({ toolbar, mobile, narrow, navigationOpen, toggleNavigation, closeNavigation,
    autoSave, onOpenAnother, onGenerator, onMesh, onSettings, onLock, children }: ToolbarProps) {
    const settingsInMenu = onMesh && onSettings;
    const menu = settingsInMenu ? t('More') : t('Database actions');
    const locations = {
        top: t('Move toolbar to top'),
        bottom: t('Move toolbar to bottom'),
        sidebar: t('Move toolbar to sidebar')
    };
    // Keep the handle mounted and captured while its bar leaves the sidebar.
    // WebKit's native icon drag can otherwise swallow the final pointerup.
    return <div ref={toolbar.region} class={mobile ? 'mobile-toolbar-region' : 'mobile-toolbar-region side__foot'}
        data-narrow={narrow || undefined} onDragStart={event => event.preventDefault()}>
        {toolbar.hidden ? <button ref={toolbar.reveal} type="button" class="round mobile-toolbar__reveal"
            style={toolbar.style} {...toolbar.pointers} aria-label={t('Show toolbar')} title={t('Show toolbar')}
            onTouchEnd={event => toolbar.completeTap(event, () => toolbar.setVisibility(true))}
            onClick={event => { if (!toolbar.consumeClick(event)) toolbar.setVisibility(true); }}><Icon name="grid" size={17} /></button>
            : <div class="mobile-toolbar" role="group" aria-label={t('Vault tools')} style={toolbar.style}>
                {mobile && <button ref={toolbar.browse} type="button" class="round mobile-toolbar__browse mobile-vault-header__toggle"
                    aria-label={t('Browse vault')} title={navigationOpen ? t('Close navigation') : t('Browse vault')}
                    aria-expanded={navigationOpen} aria-controls="vault-navigation" onClick={toggleNavigation}>
                    <SidebarPanelIcon open={navigationOpen} />
                </button>}
                {onOpenAnother && <button type="button" class="round" aria-label={t('Open another vault')} title={t('Open another vault')}
                    onClick={() => { closeNavigation(); onOpenAnother(); }}><Icon name="folder-plus" size={18} /></button>}
                {onGenerator && <button type="button" class="round sidebar-generator"
                    aria-label={t('Password generator')} title={t('Password generator')}
                    onClick={() => { closeNavigation(); onGenerator(); }}><Icon name="key" size={17} /></button>}
                {onMesh ? <button type="button" class="round" id="open-mesh" aria-label={t('Mesh')} title={t('Mesh')}
                    onClick={event => { closeNavigation(); onMesh(event.currentTarget); }}><Icon name="sync-alt" size={17} /></button>
                    : onSettings && <button type="button" class="round" id="open-settings" aria-label={t('Settings')} title={t('Settings')}
                        onClick={event => { closeNavigation(); onSettings(event.currentTarget); }}><Icon name="gear" size={17} /></button>}
                <button type="button" class="round" id="lock" aria-label={t('Lock')}
                    title={t(autoSave ? 'Save all vaults and lock' : 'Lock vaults')}
                    onClick={() => { closeNavigation(); onLock(); }}><Icon name="lock" size={17} /></button>
                <EntryActions compact label={menu} title={menu}
                    drag={{ ...toolbar.pointers, completeTap: toolbar.completeTap, hint: t('Drag to move the toolbar.'), consumeClick: toolbar.consumeClick }}>
                    {dismiss => <>
                        {children}
                        <hr class="mobile-toolbar__separator" />
                        {settingsInMenu && <button type="button" id="open-settings"
                            onClick={() => { closeNavigation(); onSettings(dismiss()); }}><Icon name="gear" size={18} />{t('Settings')}</button>}
                        {(['top', 'bottom', 'sidebar'] as const).map(dock => dock !== toolbar.dock && !(mobile && dock === 'sidebar') &&
                            <button key={dock} type="button" onClick={() => {
                                toolbar.move(dock);
                                dismiss()?.focus({ preventScroll: true });
                            }} data-dock={dock} onKeyDown={event => toolbar.nudge(event, dismiss)}>
                                <Icon name={dock === 'sidebar' ? 'folder' : 'download'} size={18} />{locations[dock]}
                            </button>)}
                        <button type="button" onClick={() => { closeNavigation(); toolbar.setVisibility(false); }}>
                            <Icon name="eye-slash" size={18} />{t('Hide toolbar')}
                        </button>
                    </>}
                </EntryActions>
                <span ref={toolbar.grip} class="mobile-toolbar__grip" aria-hidden="true"
                    onMouseDown={event => event.preventDefault()} title={t('Drag to move the toolbar.')} {...toolbar.pointers} />
            </div>}
    </div>;
}
