import { XmlUtils } from 'kdbxweb';

// Use the local XML DOM for node insertion and text, adding the events
// needed to exercise Preact's real rendering and effect lifecycle.
export function container(scrollIntoView = (_options?: ScrollIntoViewOptions) => {}) {
    const doc = XmlUtils.parse('<root/>');
    const create = doc.createElementNS.bind(doc);
    const text = doc.createTextNode.bind(doc);
    doc.createTextNode = value => {
        const node = text(value);
        // Preact patches Text.data. The XML DOM stores nodeValue separately.
        Object.defineProperty(node, 'data', {
            get: () => node.nodeValue,
            set: (next: string) => { node.nodeValue = next; }
        });
        node.remove = () => { node.parentNode?.removeChild(node); };
        return node;
    };
    doc.createElementNS = (namespace, tag) => {
        const node = create(namespace, tag);
        if (tag === 'input') Object.assign(node, { checked: false });
        const events = new Map<string, EventListener>();
        return Object.assign(node, {
            // XML elements lack the mutable style object Preact uses for inline styles.
            style: {},
            scrollIntoView,
            remove() { node.parentNode?.removeChild(node); },
            addEventListener: (key: string, handler: EventListener) => events.set(key, handler),
            removeEventListener: (key: string) => events.delete(key),
            dispatchEvent(event: Event) {
                Object.defineProperty(event, 'currentTarget', { configurable: true, value: node });
                events.get(event.type)?.call(node, event);
                return !event.defaultPrevented;
            },
            click() { node.dispatchEvent(new Event('click')); }
        });
    };
    return doc.documentElement;
}
