import { betaDemo, betaOrigin } from '../../extensions/connect/client/userscript/mesh/build';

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
            <p>On the network owner’s device, open <strong>Extensions → KeeWebX Connect</strong>. Turn on <strong>Allow browser extension connections</strong> and <strong>Autofill via Mesh</strong>.</p>
            <p data-direct>On the network owner’s device, open <strong>Mesh → Devices → Add device</strong>. Show the QR code on either screen and scan it with the other.</p>
            <p data-once hidden>On the network owner’s device, open <strong>Mesh → Devices</strong> and choose <strong>One-time fill via Headless</strong>.</p>
            <div class="actions">
                <button type="button" id="show-qr">Show QR code</button>
                <button type="button" id="scan-qr" class="secondary">Scan owner QR</button>
            </div>
            <label class="option"><input type="checkbox" autocomplete="off" id="remember"> Remember this browser</label>
            <small id="storage-hint">Optional. Save the pairing on this device. Each fill still needs approval.</small>
            <details id="manual">
                <summary>Enter invitation instead</summary>
                <p data-direct>On the owner’s device, choose <strong>Add device → Show QR code</strong>. Expand <strong>Private invitation code</strong> and paste the text below.</p>
                <p data-once hidden>In the one-time panel, choose <strong>Show QR code</strong>. Expand <strong>Invitation</strong> and paste the text below.</p>
                <label for="invitation">Private invitation</label>
                <textarea id="invitation" rows="2" maxlength="512" spellcheck="false" autocomplete="off"
                    autocapitalize="off" placeholder="Paste invitation"></textarea>
                <button type="button" id="join">Pair browser</button>
            </details>
            <details id="other-mode">
                <summary>Other connection options</summary>
                <label class="option"><input type="checkbox" autocomplete="off" id="headless"> One-time fill via Headless</label>
                <small>This pairing lasts for one request and cannot be saved.</small>
            </details>
        </section>
        <section id="scan" hidden>
            <h2>Scan with KeeWebX</h2>
            <p><span data-direct>On the owner’s device, choose <strong>Add device → Scan QR code</strong>.</span><span data-once hidden>In the one-time panel, choose <strong>Scan browser QR</strong>.</span> Keep this code private. It expires in two minutes.</p>
            <img id="browser-qr" alt="Temporary Connect pairing code" draggable="false" hidden>
        </section>
        <section id="camera" hidden>
            <h2>Scan the owner’s QR code</h2>
            <p data-direct>On the owner’s device, choose <strong>Add device → Show QR code</strong>.</p>
            <p data-once hidden>In the one-time panel, choose <strong>Show QR code</strong>.</p>
            <video id="preview" muted playsinline disablepictureinpicture disableremoteplayback></video>
            <button type="button" id="cancel-scan" class="secondary">Cancel</button>
        </section>
        <section id="compare" hidden>
            <h2>Compare both codes</h2>
            <bdi id="owner-details" hidden></bdi>
            <p>Check that KeeWebX shows <strong>autofill requests only</strong> with no vault access. Confirm on both devices only if the full codes match and the site is <bdi>${betaOrigin}</bdi>.</p>
            <code></code>
            <div class="actions">
                <button type="button" id="matches">Codes match</button>
                <button type="button" id="reject" class="secondary">Cancel</button>
            </div>
        </section>
        <section id="direct" hidden>
            <h2>Paired devices</h2>
            <p id="browser-key"></p>
            <p id="device-hint"></p>
            <p>In <strong>Mesh → Vaults</strong>, the vault owner must select this browser under <strong>Allow autofill requests</strong>.</p>
            <details id="fill-help">
                <summary>No approval prompt?</summary>
                <p>Check the browser key above. On the selected device, keep KeeWebX visible with the test vault saved and unlocked.</p>
                <p>Use one test entry with this exact URL, including the path<br><bdi>${betaDemo}</bdi></p>
                <p>Use a plain username and a protected test password. Enable search and Auto-Type. The built-in demo vault cannot provide logins.</p>
            </details>
            <label for="provider" id="provider-label" hidden>Request from</label>
            <select id="provider" hidden></select>
            <button type="button" class="secondary" id="refresh-providers">Refresh devices</button>
            <small>To refresh, start here, then select <strong>Send device list</strong> on the network owner’s device.</small>
            <p id="storage-status" hidden></p>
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
            <button type="button" id="clear" class="secondary" hidden>Clear fields</button>
            <small id="clear-hint" hidden>Filled fields clear automatically after 30 seconds.</small>
        </section>
    </main>
    <script>${script}</script>
</body>
</html>
`;
}
