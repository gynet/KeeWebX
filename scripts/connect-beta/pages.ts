import { betaDemo } from '../../extensions/connect/client/userscript/mesh/build';

export function page(policy: string, script: string, styles: string, icon: string) {
    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="referrer" content="no-referrer">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Test one login · KeeWebX Connect Beta</title>
    <link rel="icon" type="image/svg+xml" href="${icon}">
    <style>${styles}</style>
</head>
<body>
    <header>
        <img src="${icon}" width="32" height="32" alt="">
        KeeWebX Connect <span>Beta</span>
    </header>
    <main>
        <h1>Test one login</h1>
        <bdi id="site">${betaDemo}</bdi>
        <p class="warning"><strong>Use synthetic data only.</strong> This page can read filled values. Never use a real password.</p>
        <div class="progress">
            <output id="output" aria-live="polite">Checking for the test userscript…</output>
            <button type="button" class="secondary" id="reset" hidden>Reset</button>
        </div>
        <div id="setup" hidden>
            <div id="missing">
                <div id="install-help">
                    <p><a id="install" href="/connect/keewebx-connect-mesh.user.js" target="_blank" rel="noopener noreferrer">Install the test userscript</a> in Violentmonkey for desktop Firefox, then return to this tab.</p>
                    <p>Already installed? Open Violentmonkey on this tab. Check that <strong>KeeWebX Connect Mesh Beta</strong> is enabled, has access to beta.keewebx.app and uses the default injection mode.</p>
                </div>
                <p id="isolation-help" hidden>In Violentmonkey, open the settings for <strong>KeeWebX Connect Mesh Beta</strong>. Restore the default injection mode or select <strong>Content</strong>, then save.</p>
                <button type="button" id="recheck">Reload and check</button>
            </div>
        </div>
        <section id="pair" hidden>
            <div class="actions">
                <button type="button" id="show-qr">Show QR code</button>
                <button type="button" id="scan-qr" class="secondary">Scan owner QR</button>
            </div>
            <details id="manual">
                <summary>Enter invitation instead</summary>
                <p>On the owner device, choose <strong>Show QR code</strong> in Connect and open <strong>Invitation</strong>. Paste the text below.</p>
                <label for="invitation">Private invitation</label>
                <textarea id="invitation" rows="2" maxlength="512" spellcheck="false" autocomplete="off"
                    autocapitalize="off" placeholder="Paste invitation"></textarea>
                <button type="button" id="join">Pair browser</button>
            </details>
        </section>
        <section id="scan" hidden>
            <h2>Scan with KeeWebX</h2>
            <p>On the owner device, open Connect and choose <strong>Scan browser QR</strong>. Keep this code private. It expires in two minutes.</p>
            <img id="browser-qr" alt="Temporary Connect pairing code" draggable="false" hidden>
        </section>
        <section id="camera" hidden>
            <h2>Scan the owner’s QR code</h2>
            <p>On the owner device, choose <strong>Show QR code</strong> in Connect.</p>
            <video id="preview" muted playsinline disablepictureinpicture disableremoteplayback></video>
            <button type="button" id="cancel-scan" class="secondary">Cancel</button>
        </section>
        <section id="compare" hidden>
            <h2>Compare both codes</h2>
            <p>Continue only if both devices show the same code and site.</p>
            <code></code>
            <div class="actions">
                <button type="button" id="matches">Codes match</button>
                <button type="button" id="reject" class="secondary">Cancel</button>
            </div>
        </section>
        <section id="login" hidden>
            <h2>Request one fill</h2>
            <p>Leave both fields empty. Choose <strong>Fill test login</strong>, then review the request in KeeWebX. This form does not submit.</p>
            <form method="post" action="/connect/demo.html" autocomplete="off">
                <label for="username">Username</label>
                <input id="username" type="text" autocomplete="off" spellcheck="false" autocapitalize="off">
                <label for="password">Password</label>
                <input id="password" type="password" autocomplete="off">
            </form>
            <button type="button" id="fill" disabled>Fill test login</button>
        </section>
    </main>
    <script>${script}</script>
</body>
</html>
`;
}
