import type { ComponentChildren } from 'preact';

/** Only the bundled library interprets an item. The shell owns routing and focus. */
export interface LibraryHost<Item> {
    selected?: Item;
    open(item: Item, trigger?: HTMLButtonElement): void;
    installed(item: Item): void;
    back(): void;
    getReturnFocus(): HTMLElement | null;
    beginPreview(trigger: HTMLButtonElement): number;
    isCurrent(request: number): boolean;
    error: string;
    setError(message: string): void;
}

export interface LibraryViews {
    controls?: ComponentChildren;
    notice?: ComponentChildren;
    installed?: ComponentChildren;
    browse: ComponentChildren;
    detail?: { headingId: string; content: ComponentChildren };
}
