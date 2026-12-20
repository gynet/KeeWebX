import type { ComponentChildren } from 'preact';
import { useId, useState } from 'preact/hooks';
import { SegmentedTabs } from 'ui-kit/segmented-tabs';
import { t } from 'app/i18n';

const tabs = ['devices', 'vaults', 'settings'] as const;
type Tab = typeof tabs[number];

interface Props extends Record<Tab, ComponentChildren> {
    setupBusy: boolean;
    initialTab?: Tab;
}

export function MeshTabs({ setupBusy, initialTab = 'devices', ...panels }: Props) {
    const [active, setActive] = useState<Tab>(setupBusy ? 'devices' : initialTab);
    const id = useId();
    const labels = { devices: t('Devices'), vaults: t('Vaults'), settings: t('Settings') };
    return <>
        {/* A live camera or confirmation belongs to the visible Devices panel. */}
        <SegmentedTabs<Tab> class="settings__tabs mesh-tabs" prefix={id} label={t('Mesh')}
            active={active} onSelect={setActive}
            options={tabs.map(tab => ({ id: tab, label: labels[tab], disabled: setupBusy && tab !== 'devices' }))} />
        {/* Keep the invitation picker and any unsaved configuration in place across tab changes. */}
        {tabs.map(tab => <div key={tab} role="tabpanel" class="mesh-tab-panel"
            id={id + '-panel-' + tab} aria-labelledby={id + '-tab-' + tab} hidden={tab !== active}>
            {panels[tab]}
        </div>)}
    </>;
}
