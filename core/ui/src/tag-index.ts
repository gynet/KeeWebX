/** Matches the case folding used by the vault's tag filter. */
export interface TagSummary {
    key: string;
    name: string;
    count: number;
}

interface TagSource {
    forEachEntry(filter: Record<string, never>, visit: (entry: { tags: readonly string[] }) => void): void;
}

export const compactTagLimit = 6;

/** One item per matching entry, even when an import repeats a tag on that entry. */
export function indexTags(files: readonly TagSource[]): TagSummary[] {
    const byKey = new Map<string, TagSummary>();
    const seen = new Set<string>();
    for (const file of files) {
        file.forEachEntry({}, entry => {
            seen.clear();
            for (const name of entry.tags) {
                const key = name.toLowerCase();
                if (!key || seen.has(key)) continue;
                seen.add(key);
                const tag = byKey.get(key);
                if (tag) tag.count++;
                else byKey.set(key, { key, name, count: 1 });
            }
        });
    }
    return [...byKey.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Pins follow the user's order. Other tags keep their frequency or search ranking. */
export function orderedTags(tags: readonly TagSummary[], pins: readonly string[]) {
    if (!pins.length) return tags;
    const byKey = new Map(tags.map(tag => [tag.key, tag]));
    const ordered: TagSummary[] = [];
    for (const key of pins) {
        const tag = byKey.get(key);
        if (tag) {
            ordered.push(tag);
            byKey.delete(key);
        }
    }
    return ordered.concat([...byKey.values()]);
}

/** A seventh chip is only needed if all six are pinned and another filter is active. */
export function compactTags(tags: readonly TagSummary[], activeKey?: string, pins: readonly string[] = []) {
    const result = orderedTags(tags, pins).slice(0, compactTagLimit);
    if (activeKey && !result.some(tag => tag.key === activeKey)) {
        const active = tags.find(tag => tag.key === activeKey);
        if (active) {
            if (result.every(tag => pins.includes(tag.key))) result.push(active);
            else result[result.length - 1] = active;
        }
    }
    return result;
}

export function movePin(pins: readonly string[], key: string, offset: -1 | 1) {
    const from = pins.indexOf(key);
    const to = from + offset;
    const next = pins.slice();
    if (from >= 0 && to >= 0 && to < pins.length) {
        [next[from], next[to]] = [next[to], next[from]];
    }
    return next;
}

export function matchingTags(tags: readonly TagSummary[], query: string) {
    const search = query.trim().toLowerCase();
    return tags.filter(tag => tag.key.includes(search)).sort((a, b) => a.key.localeCompare(b.key));
}
