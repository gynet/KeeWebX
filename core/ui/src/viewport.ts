import { useLayoutEffect, useMemo, useState } from 'preact/hooks';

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
