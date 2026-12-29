export function storedWebsiteUrl(value: string): URL | undefined {
    // URL parsing otherwise silently removes controls and repairs backslashes.
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f\\]/.test(value)) return undefined;
    const trimmed = value.trim();
    const address = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const authority = address.slice(address.indexOf('://') + 3).split(/[/?#]/, 1)[0];
    // Checking the authority also rejects empty userinfo, which URL erases.
    if (!authority || authority.includes('@') || authority.endsWith(':')) return undefined;
    try {
        const url = new URL(address);
        return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
            ? url : undefined;
    } catch {
        return undefined;
    }
}
