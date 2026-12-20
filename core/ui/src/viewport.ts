import { useLayoutEffect, useMemo, useState } from 'preact/hooks';
import { isStandalone, standaloneMode } from 'comp/browser/standalone';

export function useStandalone() {
    return isStandalone(useMediaQuery(standaloneMode));
}

export function useStandaloneViewport() {
    const installed = useStandalone();
    useLayoutEffect(() => {
        if (!installed) return;
        const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
        const original = viewport?.content;
        if (viewport) viewport.content += ', minimum-scale=1, maximum-scale=1, user-scalable=no';
        document.documentElement.setAttribute('data-standalone', '');

        // WebKit can ignore viewport scale limits. Cancel its zoom gestures
        // without intercepting single-finger scrolling or toolbar drags.
        const preventZoom = (event: Event) => event.preventDefault();
        document.addEventListener('gesturestart', preventZoom, { passive: false });
        document.addEventListener('gesturechange', preventZoom, { passive: false });
        return () => {
            document.removeEventListener('gesturestart', preventZoom);
            document.removeEventListener('gesturechange', preventZoom);
            document.documentElement.removeAttribute('data-standalone');
            if (viewport && original !== undefined) viewport.content = original;
        };
    }, [installed]);
}

// A vault can finish opening as a window is resized or rotated. Subscribe
// before paint and read again so a change during mount cannot be missed.
export function useViewportWidth() {
    const [width, setWidth] = useState(() => window.innerWidth);
    useLayoutEffect(() => {
        const read = () => setWidth(window.innerWidth);
        window.addEventListener('resize', read);
        read();
        return () => window.removeEventListener('resize', read);
    }, []);
    return width;
}

export function useMediaQuery(query: string) {
    const media = useMemo(() => window.matchMedia(query), [query]);
    const [matches, setMatches] = useState(media.matches);
    useLayoutEffect(() => {
        const read = () => setMatches(media.matches);
        media.addEventListener('change', read);
        read();
        return () => media.removeEventListener('change', read);
    }, [media]);
    return matches;
}
