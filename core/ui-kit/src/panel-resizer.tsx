import { useRef } from 'preact/hooks';

/** Accessible splitter. The owner controls layout and persistence. */
export function PanelResizer({ label, value, min, max, edge = 'right', controls, onChange, onReset }: {
    label: string; value: number; min: number; max: number;
    edge?: 'right' | 'top'; controls?: string;
    onChange: (value: number) => void; onReset: () => void;
}) {
    const drag = useRef<{ id: number; start: number; value: number } | null>(null);
    const horizontal = edge === 'top';
    // Moving the top edge up increases the height of the pane below it.
    const position = (event: PointerEvent) => horizontal ? -event.clientY : event.clientX;
    const finish = (event: PointerEvent) => {
        if (drag.current?.id === event.pointerId) drag.current = null;
    };
    const change = (next: number) => onChange(Math.round(Math.max(min, Math.min(max, next))));
    return <div class="panel-resizer" role="separator" tabIndex={0} aria-label={label} aria-controls={controls}
        aria-orientation={horizontal ? 'horizontal' : 'vertical'} aria-valuenow={value} aria-valuemin={min} aria-valuemax={max}
        onDblClick={onReset}
        onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            // Native mouse focus clears :focus-visible after a keyboard interaction.
            if (event.pointerType !== 'mouse') {
                event.preventDefault();
                event.currentTarget.focus({ preventScroll: true });
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { id: event.pointerId, start: position(event), value };
        }}
        onPointerMove={(event) => {
            const gesture = drag.current;
            if (gesture?.id === event.pointerId) change(gesture.value + position(event) - gesture.start);
        }}
        onTouchMove={(event) => {
            // The Tags divider owns this drag. A native fling can swallow the
            // next tap on a different control, even after switching layouts.
            if (horizontal && drag.current && event.touches.length === 1 && event.cancelable) event.preventDefault();
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onKeyDown={(event) => {
            if (event.key === 'Home') change(min);
            else if (event.key === 'End') change(max);
            else if (event.key === (horizontal ? 'ArrowUp' : 'ArrowRight')) change(value + 10);
            else if (event.key === (horizontal ? 'ArrowDown' : 'ArrowLeft')) change(value - 10);
            else if (event.key === 'Enter') onReset();
            else return;
            event.preventDefault();
        }} />;
}
