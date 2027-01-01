/** Reject noncanonical inputs before URL parsing can silently normalize them. */
export function webPushAudience(endpoint: string): string {
    if (typeof endpoint !== 'string' || endpoint.length > 2048) throw Error('unsupported push endpoint');
    if (/^https:\/\/web\.push\.apple\.com\/[a-zA-Z0-9_-]{16,1024}$/.test(endpoint)) return 'https://web.push.apple.com';
    if (/^https:\/\/updates\.push\.services\.mozilla\.com\/wpush\/v2\/[a-zA-Z0-9_-]{16,1024}$/.test(endpoint)) {
        return 'https://updates.push.services.mozilla.com';
    }
    if (/^https:\/\/fcm\.googleapis\.com\/fcm\/send\/[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?$/.test(endpoint) &&
        endpoint.length >= 'https://fcm.googleapis.com/fcm/send/'.length + 16) return 'https://fcm.googleapis.com';
    throw Error('unsupported push endpoint');
}
