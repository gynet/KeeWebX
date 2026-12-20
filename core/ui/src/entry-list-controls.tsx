import type { ComponentChildren } from 'preact';
import { Icon } from 'ui-kit/mark';
import './entry-list-controls.css';

/** Presentation only: callers retain search, draft and session access guards. */
export function EntryListControls({ scope, search, create, error, count, sort, color, options, templates }: {
    scope?: ComponentChildren;
    search: ComponentChildren;
    create: ComponentChildren;
    error?: ComponentChildren;
    count: string;
    sort: ComponentChildren;
    color: ComponentChildren;
    options: ComponentChildren;
    templates: ComponentChildren;
}) {
    return <div class="entry-list-controls">
        {scope && <div class="entry-list-controls__scope">{scope}</div>}
        <div class="entry-list-controls__primary">{search}{create}</div>
        {error}
        {(sort || color) && <div class="entry-list-controls__filters">
            <div><Icon name="sort" size={16} />{sort}</div>
            <div><Icon name="paint-brush" size={16} />{color}</div>
        </div>}
        <div class="entry-list-controls__secondary">
            <p class="list__meta" aria-live="polite" aria-atomic="true">{count}</p>
            {options}
            {templates}
        </div>
    </div>;
}
