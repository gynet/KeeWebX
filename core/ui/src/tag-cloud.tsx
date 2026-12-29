import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { TagPinStore } from 'comp/settings/tag-pins';
import { Icon } from 'ui-kit/icons';
import { tagColor } from 'ui-kit/tag-color';
import { t } from './i18n';
import { compactTagLimit, compactTags, matchingTags, movePin, orderedTags, type TagSummary } from './tag-index';
import './tag-cloud.css';

interface TagCloudProps {
    tags: readonly TagSummary[];
    active?: string;
    dots: boolean;
    pinStore: TagPinStore;
    onSelect(tag?: string): void;
}

type View = 'compact' | 'all' | 'edit';

export function TagCloud({ tags, active, dots, pinStore, onSelect }: TagCloudProps) {
    const [view, setView] = useState<View>('compact');
    const [query, setQuery] = useState('');
    const [feedback, setFeedback] = useState({ saved: true, message: '' });
    const id = useId();
    const section = useRef<HTMLElement>(null);
    const toggle = useRef<HTMLButtonElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const activeKey = active?.toLowerCase();
    const expanded = view !== 'compact';
    const editing = view === 'edit';
    const showList = expanded || dots;
    const pins = pinStore.resolve(tags).slice(0, compactTagLimit);
    const full = pins.length === compactTagLimit;
    const visible = expanded ? orderedTags(matchingTags(tags, query), pins) : compactTags(tags, activeKey, pins);

    useLayoutEffect(() => {
        if (view === 'compact') return;
        section.current?.scrollIntoView({ block: 'start' });
        // Leave the list visible on touch devices until the user requests the keyboard.
        if (view === 'edit') toggle.current?.focus({ preventScroll: true });
        else if (matchMedia('(pointer: fine)').matches) input.current?.focus({ preventScroll: true });
    }, [view]);

    function close() {
        if (view === 'all') setQuery('');
        setView(editing ? 'all' : 'compact');
        toggle.current?.focus();
    }

    function changePins(order: readonly string[], message: string) {
        setFeedback({ saved: pinStore.save(order), message });
    }

    function togglePin({ key, name }: TagSummary, pinned: boolean) {
        if (pinned) changePins(pins.filter(pin => pin !== key), t('Unpinned {}', name));
        else if (!full) changePins([...pins, key], t('Pinned {}', name));
    }

    function move(tag: TagSummary, direction: -1 | 1) {
        const next = movePin(pins, tag.key, direction);
        changePins(next, t('{} is now in position {}', tag.name, String(next.indexOf(tag.key) + 1)));
    }

    return <section class={expanded ? 'tag-cloud tag-cloud--expanded' : 'tag-cloud'} ref={section} aria-label={t('Tags')} onKeyDown={event => {
        if (!expanded || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (query) setQuery('');
        else close();
    }}>
        <div class="tag-cloud__tools">
            <div class="side__section-header">
                <h2 class="side__heading">{editing ? t('Pin tags') : t('Tags')}
                    <span aria-hidden="true">{editing ? pins.length + '/' + compactTagLimit : tags.length}</span>
                </h2>
                {view === 'all' && <button type="button" onClick={() => setView('edit')}>{t('Edit')}</button>}
                <button type="button" ref={toggle} aria-expanded={editing ? undefined : expanded} aria-controls={id}
                    onClick={() => expanded ? close() : setView('all')}>
                    {editing ? t('Done') : expanded ? t('Close') : t('All tags')}
                    {!editing && <Icon name="chevron" size={14} />}
                </button>
            </div>
            {expanded && <label class="tag-cloud__search">
                <Icon name="search" size={16} />
                <input type="search" ref={input} value={query} aria-label={t('Search tag')} placeholder={t('Search tag')}
                    onInput={event => setQuery(event.currentTarget.value)} />
            </label>}
            {editing && full && <p class="tag-cloud__notice">{t('Unpin a tag to pin another.')}</p>}
            {!feedback.saved && <p class="tag-cloud__notice" role="alert">{t('Tag order is temporary on this device.')}</p>}
            <span class="sr-only" aria-live="polite">{feedback.message}</span>
        </div>
        <div id={id}>
            <div class={showList ? 'tags tags--dots' : 'tags'}>
                {visible.map(tag => {
                    const rank = pins.indexOf(tag.key);
                    return editing
                        ? <PinEditorRow key={tag.key} tag={tag} rank={rank} total={pins.length} full={full}
                            allowMove={!query.trim()} onToggle={() => togglePin(tag, rank >= 0)}
                            onMove={direction => move(tag, direction)} />
                        : <TagFilter key={tag.key} tag={tag} list={showList} pinned={rank >= 0}
                            selected={tag.key === activeKey} onSelect={onSelect} />;
                })}
            </div>
            {!visible.length && <p class="tag-cloud__empty" role="status">{t('No matching tags')}</p>}
        </div>
    </section>;
}

function TagFilter({ tag, selected, list, pinned, onSelect }: {
    tag: TagSummary;
    selected: boolean;
    list: boolean;
    pinned: boolean;
    onSelect(tag?: string): void;
}) {
    const count = t('{} items', String(tag.count));
    const description = pinned ? t('Pinned') + ' · ' + count : count;
    return <button class={selected ? 'tag tag--on' : 'tag'} type="button" style={tagColor(tag.name)}
        aria-pressed={selected} aria-description={description} title={description}
        onClick={() => onSelect(selected ? undefined : tag.name)}>
        <span class={list ? 'tag__text' : 'tag__text kx-glass'} data-pinned={pinned || undefined}>
            <span class="tag-cloud__name" dir="auto">{tag.name}</span>
            {list && <span class="tag-cloud__count" aria-hidden="true">{tag.count}</span>}
        </span>
    </button>;
}

function PinEditorRow({ tag, rank, total, full, allowMove, onToggle, onMove }: {
    tag: TagSummary;
    rank: number;
    total: number;
    full: boolean;
    allowMove: boolean;
    onToggle(): void;
    onMove(direction: -1 | 1): void;
}) {
    const pinned = rank >= 0;
    const action = pinned ? t('Unpin {}', tag.name) : t('Pin {}', tag.name);
    return <div class="tag-cloud__row">
        <button type="button" class="tag-cloud__pin" aria-label={action} title={action}
            disabled={full && !pinned} data-pinned={pinned || undefined} onClick={onToggle}>
            <Icon name={pinned ? 'check' : 'plus'} size={16} />
            <span class="tag-cloud__name" dir="auto">{tag.name}</span>
        </button>
        {pinned && allowMove && total > 1 && ([-1, 1] as const).map(direction => {
            const label = direction < 0 ? t('Move {} up', tag.name) : t('Move {} down', tag.name);
            const blocked = rank + direction < 0 || rank + direction >= total;
            return <button key={direction} type="button" class="tag-cloud__move" aria-label={label} title={label}
                aria-disabled={blocked} onClick={() => { if (!blocked) onMove(direction); }}>
                <Icon name="chevron" size={16} />
            </button>;
        })}
    </div>;
}
