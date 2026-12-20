export const standaloneMode = '(display-mode: standalone)';

/** Home Screen web apps on iOS may only expose navigator.standalone. */
export function isStandalone(displayModeMatches = matchMedia(standaloneMode).matches) {
    return (navigator as Navigator & { standalone?: boolean }).standalone === true || displayModeMatches;
}
