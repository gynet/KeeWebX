import { useId } from 'preact/hooks';
import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { OwnerChoice } from './ownership-ui';

interface ChoiceProps {
    icon: 'plus' | 'qrcode';
    name: string;
    hint: string;
    disabled?: boolean;
    choose(event: MouseEvent): void;
}

function Choice({ icon, name, hint, disabled, choose }: ChoiceProps) {
    const description = useId();
    return <button type="button" class="pill" disabled={disabled} aria-label={name}
        aria-describedby={description} onClick={choose}>
        <Icon name={icon} size={22} />
        <strong>{name}</strong>
        <small id={description}>{hint}</small>
    </button>;
}

export function NetworkChoices({ create, join, creating }: { create(): void; join(): void; creating: boolean }) {
    const ownerHint = useId();
    return <>
        <div class="device-sync__choices device-sync__network-choices">
            <Choice name={t('Create network')} icon="plus" disabled={creating} choose={create}
                hint={t('Start a new Mesh. This device approves new members.')} />
            <Choice name={t('Join existing network')} icon="qrcode" disabled={creating} choose={join}
                hint={t('Connect to a Mesh you already use.')} />
        </div>
        <OwnerChoice id={ownerHint} />
    </>;
}

export function SetupHeader({ title, back, joining }: { title: string; back(): void; joining?: boolean }) {
    return <div class="device-sync__actions">
        <strong>{title}</strong>
        <button type="button" class="link" onClick={back}>{joining ? t('Cancel') : t('Back')}</button>
    </div>;
}
