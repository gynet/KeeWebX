import { useId } from 'preact/hooks';
import { t } from './i18n';

export const tagSeparators = /[,;\n]/;

export function TagInput({ multiple = false, value, onInput }: {
    multiple?: boolean;
    value: string;
    onInput: (text: string) => void;
}) {
    const id = useId();
    const hint = id + '-hint';
    return <div class={multiple ? 'field-label' : 'vault-form__field'}>
        <label for={id}>{multiple ? t('Tags') : t('Tag name')}</label>
        <input id={id} class="input" value={value} aria-describedby={hint}
            placeholder={multiple ? t('work, geo:Paris; travel') : undefined}
            maxLength={multiple ? undefined : 1024}
            onInput={event => onInput(event.currentTarget.value)} />
        <span id={hint} class="tag-input__hint">{multiple
            ? t('Separate tags with commas (,) or semicolons (;). Colons are allowed in tags like geo:Paris.')
            : t('Enter one tag, like geo:Paris. Leave out commas (,) and semicolons (;).')}</span>
    </div>;
}
