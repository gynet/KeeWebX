/** Home Screen web apps on iOS may only expose navigator.standalone. */
export function isStandalone() {
    return (navigator as Navigator & { standalone?: boolean }).standalone === true ||
        matchMedia('(display-mode: standalone)').matches;
}
