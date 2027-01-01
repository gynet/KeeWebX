// Only the synthetic form accepts an inline request. The cross-site lab keeps
// its existing two-origin ticket protocol and cannot opt into this bridge.
export const betaOrigin = 'https://beta.keewebx.app';
export const betaDemo = betaOrigin + '/connect/demo.html';
export const requestDemo = 'keewebx/connect/demo/request/1';
export const fillDeadline = 45_000;
export function onDemoPage() {
    return window.top === window && !window.opener && window.isSecureContext && location.href === betaDemo;
}

// Only the hosted TURN provider may use this broader guard. The demo bridge
// and its permission to fill a synthetic form remain locked to onDemoPage.
export function onConnectRelayPage() {
    return onDemoPage() || (window.top === window && !!window.opener && !window.opener.closed &&
        window.isSecureContext && location.href === betaOrigin + '/connect/fill.html');
}
