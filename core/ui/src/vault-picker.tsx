import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { AnchoredDialog } from 'ui-kit/anchored-dialog';
import { Icon } from 'ui-kit/icons';
import { t } from './i18n';
import 'ui-kit/anchored-dialog.css';
import './vault-picker.css';

interface VaultPickerProps {
    choices: readonly { id: string; label: string; indicator?: ComponentChildren }[];
    value: string;
    onChange(id: string): boolean;
}

export function VaultPicker({ choices, value, onChange }: VaultPickerProps) {
    const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
    const label = choices.find(item => item.id === value)?.label;
    const dismiss = () => setAnchor(null);
    return <>
        <button type="button" class="vault-picker__trigger" title={label}
            aria-haspopup="dialog" aria-expanded={!!anchor}
            onClick={event => setAnchor(event.currentTarget)}
            onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    setAnchor(event.currentTarget);
                }
            }}>
            <span>{label}</span><Icon name="chevron-down" />
        </button>
        {anchor && <AnchoredDialog anchor={anchor} className="vault-picker" label={t('Open vaults')} onClose={dismiss}>
            <header class="vault-picker__heading">
                <h2>{t('Open vaults')}</h2>
                <button type="button" class="icon-btn" aria-label={t('Close')} onClick={dismiss}><Icon name="times" size={19} /></button>
            </header>
            <div onKeyDown={event => {
                if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const options = event.currentTarget.querySelectorAll('button');
                const index = Array.from(options).indexOf(event.target as HTMLButtonElement);
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
                    (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
                options[next]?.focus();
            }}>
                {choices.map(choice => <button key={choice.id} class="vault-picker__option" type="button"
                    data-vault-id={choice.id} aria-pressed={choice.id === value} autoFocus={choice.id === value}
                    onClick={() => {
                        // Selection stays controlled by the host. Reveal any draft error.
                        dismiss();
                        if (choice.id !== value) onChange(choice.id);
                    }}>
                    <span>{choice.id === value && <Icon name="check" size={18} />}</span>
                    <span>{choice.label}</span>
                    {choice.indicator}
                </button>)}
            </div>
        </AnchoredDialog>}
    </>;
}
