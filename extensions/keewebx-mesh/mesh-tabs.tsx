import type { ComponentChildren } from 'preact';
import { useId } from 'preact/hooks';
import { SegmentedTabs } from 'ui-kit/segmented-tabs';
import { t } from 'app/i18n';

const tabs = ['devices', 'vaults', 'settings'] as const;
export type MeshTab = typeof tabs[number];

interface Props extends Record<MeshTab, ComponentChildren> {
    setupBusy: boolean;
    selected: MeshTab;
    onSelect(tab: MeshTab): void;
}

export function MeshTabs({ setupBusy, selected, onSelect, ...panels }: Props) {
    const active = setupBusy ? 'devices' : selected;
    const id = useId();
    const labels = { devices: t('Devices'), vaults: t('Vaults'), settings: t('Settings') };
    return <>
        {/* A live camera or confirmation belongs to the visible Devices panel. */}
        <SegmentedTabs<MeshTab> class="settings__tabs mesh-tabs" prefix={id} label={t('Mesh')}
            active={active} onSelect={onSelect}
            options={tabs.map(tab => ({ id: tab, label: labels[tab], disabled: setupBusy && tab !== 'devices' }))} />
        {/* Keep the invitation picker and any unsaved configuration in place across tab changes. */}
        {tabs.map(tab => <div key={tab} role="tabpanel" class="mesh-tab-panel"
            id={id + '-panel-' + tab} aria-labelledby={id + '-tab-' + tab} hidden={tab !== active}>
            {panels[tab]}
        </div>)}
    </>;
}
