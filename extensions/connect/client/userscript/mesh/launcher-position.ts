type Position = { x: number; y: number };
type Drag = { pointer: number; x: number; y: number; left: number; top: number };
type Preferences = {
    getValue(key: string): Promise<unknown>;
    setValue(key: string, value: unknown): Promise<void>;
    deleteValue(key: string): Promise<void>;
};

const size = 44;
const clamp = (value: number) => Math.min(1, Math.max(0, value));

function axis(start: number, length: number) {
    const room = Math.max(0, length - size);
    const inset = Math.min(8, room / 2);
    const travel = room - 2 * inset;
    return {
        pixel: (fraction?: number) => start + (fraction === undefined
            ? Math.max(inset, room - 20) : inset + travel * fraction),
        fraction: (pixel: number) => travel ? clamp((pixel - start - inset) / travel) : 0.5
    };
}

function viewport() {
    const view = window.visualViewport;
    return {
        x: axis(view?.offsetLeft ?? 0, view?.width || window.innerWidth),
        y: axis(view?.offsetTop ?? 0, view?.height || window.innerHeight)
    };
}

function valid(value: unknown): value is Position {
    const point = value as Position | null;
    return !!point && clamp(point.x) === point.x && clamp(point.y) === point.y;
}

async function preferenceKey() {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(location.origin));
    return 'kwx-launcher-' + btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export class LauncherPosition {
    private saved?: Position;
    private drag?: Drag;
    private dragged = false;
    private changed = false;
    private readonly key = preferenceKey();

    constructor(private button: HTMLButtonElement, private preferences: Preferences, signal?: AbortSignal) {
        button.style.width = button.style.height = size + 'px';
        button.addEventListener('pointerdown', this.start, { signal });
        button.addEventListener('pointermove', this.move, { signal });
        button.addEventListener('pointerup', this.end, { signal });
        button.addEventListener('pointercancel', this.end, { signal });
        button.addEventListener('lostpointercapture', this.end, { signal });
        button.addEventListener('keydown', event => {
            if (!event.isTrusted || event.key !== 'Home' || this.drag) return;
            event.preventDefault();
            this.save(undefined);
        }, { signal });
        window.addEventListener('resize', this.layout, { signal });
        window.visualViewport?.addEventListener('resize', this.layout, { signal });
        window.visualViewport?.addEventListener('scroll', this.layout, { signal });
        this.layout();
        void this.key.then(key => preferences.getValue(key)).then(value => {
            if (!signal?.aborted && !this.changed && valid(value)) {
                this.saved = value;
                if (!this.drag) this.layout();
            }
        }).catch(() => {}); // Storage is optional for dragging.
    }

    // A captured pointer can generate a trusted click even after a long drag.
    // The next press starts fresh. Keyboard activation has no click count.
    suppressClick(event: MouseEvent) {
        return this.dragged && event.detail > 0;
    }

    private readonly layout = () => {
        const { x, y } = viewport();
        this.button.style.left = x.pixel(this.saved?.x) + 'px';
        this.button.style.top = y.pixel(this.saved?.y) + 'px';
    };

    private readonly start = (event: PointerEvent) => {
        if (!event.isTrusted || !event.isPrimary || event.button !== 0 || this.drag) return;
        this.dragged = false;
        const { left, top } = this.button.getBoundingClientRect();
        this.button.setPointerCapture(event.pointerId);
        this.drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left, top };
    };

    private readonly move = (event: PointerEvent) => {
        const drag = this.drag;
        if (!event.isTrusted || !drag || event.pointerId !== drag.pointer) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!this.dragged && Math.hypot(dx, dy) < 6) return;
        this.dragged = true;
        const { x, y } = viewport();
        const point = { x: x.fraction(drag.left + dx), y: y.fraction(drag.top + dy) };
        this.button.style.cursor = 'grabbing';
        this.button.style.left = x.pixel(point.x) + 'px';
        this.button.style.top = y.pixel(point.y) + 'px';
        return point;
    };

    private readonly end = (event: PointerEvent) => {
        if (!event.isTrusted || event.pointerId !== this.drag?.pointer) return;
        const point = event.type === 'pointerup' ? this.move(event) : undefined;
        this.drag = undefined;
        this.button.style.cursor = 'pointer';
        if (point) this.save(point);
        else this.layout();
    };

    private save(point?: Position) {
        this.changed = true;
        this.saved = point;
        this.layout();
        void this.key.then(key => point ? this.preferences.setValue(key, point) :
            this.preferences.deleteValue(key)).catch(() => {});
    }
}
