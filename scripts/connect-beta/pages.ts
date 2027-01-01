import { betaDemo, betaOrigin } from '../../extensions/connect/client/userscript/mesh/build';

export const connectionControls = `<fieldset id="connection-mode" aria-label="Connection mode" aria-describedby="relay-help">
    <label class="option"><input type="radio" name="connection-mode" id="direct-only" autocomplete="off" checked>Direct only</label>
    <label class="option"><input type="radio" name="connection-mode" id="allow-relay" autocomplete="off">Use relay if direct connection fails</label>
    <label class="option"><input type="radio" name="connection-mode" id="relay-only" autocomplete="off">Relay only</label>
    <small id="relay-help">Both devices must allow KeeWebX Relay (TURN). It forwards encrypted traffic and sees your IP address. Relay only never tries a direct connection.</small>
    <small id="relay-save-error" role="status" hidden>Setting not saved. This choice applies here only.</small>
</fieldset>`;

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
        <h1>KeeWebX Connect</h1> <span>Beta</span>
    </header>
    <main>
        <bdi id="site">${betaDemo}</bdi>
        <p class="warning"><strong>Use synthetic data only.</strong> This page can read filled values. Never use a real password.</p>
        <div class="progress">
            <output id="output" aria-live="polite">Checking for the test userscript…</output>
            <button type="button" class="secondary" id="reset" hidden>Reset</button>
        </div>
        <details id="connection" hidden>
            <summary>Connection · <span id="connection-status" aria-live="polite">Direct only</span></summary>
            ${connectionControls}
        </details>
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
            <p>On the network owner’s device, open <strong>Mesh → Devices → Add device</strong>. Show the QR code on either screen and scan it with the other.</p>
            <div class="actions">
                <button type="button" id="show-qr">Show QR code</button>
                <button type="button" id="scan-qr" class="secondary">Scan owner QR</button>
            </div>
            <label class="option"><input type="checkbox" autocomplete="off" id="remember"> Remember this browser</label>
            <small id="storage-hint">Optional. Save the pairing on this device. Each fill still needs approval.</small>
            <details id="manual">
                <summary>Enter invitation instead</summary>
                <p>On the owner’s device, choose <strong>Add device → Show QR code</strong>. Expand <strong>Private invitation code</strong> and paste the text below.</p>
                <label for="invitation">Private invitation</label>
                <textarea id="invitation" rows="2" maxlength="512" spellcheck="false" autocomplete="off"
                    autocapitalize="off" placeholder="Paste invitation"></textarea>
                <button type="button" id="join">Pair browser</button>
            </details>
        </section>
        <section id="scan" hidden>
            <h2>Scan with KeeWebX</h2>
            <p>On the owner’s device, choose <strong>Add device → Scan QR code</strong>. Keep this code private. It expires in two minutes.</p>
            <img id="browser-qr" alt="Temporary Connect pairing code" draggable="false" hidden>
        </section>
        <section id="camera" hidden>
            <h2>Scan the owner’s QR code</h2>
            <p>On the owner’s device, choose <strong>Add device → Show QR code</strong>.</p>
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
        <section id="login" hidden>
            <div class="reachability" id="reachability">
                <details>
                    <summary>Devices · <span id="online-summary" aria-live="polite">Checking…</span></summary>
                    <ul id="online-devices"></ul>
                    <small>Online devices are ready for login searches. KeeWebX checks vault access again on every search.</small>
                </details>
                <button type="button" id="retry-online" class="secondary" aria-label="Retry device checks">Retry</button>
            </div>
            <h2>Test autofill</h2>
            <p>Leave both fields empty. Choose a login, then approve it in KeeWebX.</p>
            <form method="post" action="/connect/demo.html" autocomplete="off">
                <div>
                    <label for="username">Username</label>
                    <input id="username" type="text" autocomplete="off" spellcheck="false" autocapitalize="off">
                </div>
                <div>
                    <label for="password">Password</label>
                    <input id="password" type="password" autocomplete="off">
                </div>
            </form>
            <div id="switch-device" hidden>
                <label for="provider">Choose a device for older fill-only access</label>
                <select id="provider" autocomplete="off"></select>
                <p id="device-hint" aria-live="polite"></p>
                <button type="button" class="secondary" id="check-devices" hidden>Check again</button>
            </div>
            <div class="actions">
                <button type="button" id="fill" disabled>Find logins</button>
                <button type="button" id="cancel-fill" class="secondary" hidden>Cancel</button>
                <button type="button" id="clear" class="secondary" hidden>Clear fields</button>
            </div>
            <div id="choices"></div>
            <small id="clear-hint" hidden>Filled fields clear automatically after 30 seconds.</small>
            <button type="button" class="secondary" id="legacy-mode">Use older fill-only access</button>
        </section>
        <section id="direct" hidden>
            <h2 id="browser-key"></h2>
            <small>Test entry URL</small>
            <bdi id="entry-url">${betaDemo}</bdi>
            <details id="authorize-help">
                <summary>How to allow autofill for this browser</summary>
                <ol>
                    <li>Open the test vault on the vault owner’s device. Check <strong>Original owner</strong> if you’re unsure.</li>
                    <li>In <strong>Mesh → Devices → Mesh members</strong>, match the browser ID above. Choose <strong>Manage autofill access</strong> and select the open vault.</li>
                    <li>Set each test entry’s <strong>URL</strong> to the address above and save the vault. The path is required. Do not add a trailing slash, query string or fragment.</li>
                </ol>
                <p>You can also select the browser under <strong>Mesh → Vaults → Open vaults → Allow Autofill</strong>. For older grants, choose <strong>Allow account suggestions</strong> to see matching accounts.</p>
            </details>
            <details id="fill-help">
                <summary>Why wasn’t a login shared?</summary>
                <p>Check that Autofill via Mesh is on. Keep the authorized vault saved and unlocked on a visible KeeWebX screen.</p>
                <p>Check the exact URL above. Older fill-only access works with a single match.</p>
                <p>Use a plain username and a protected test password. Enable search and Auto-Type. The built-in demo vault cannot provide logins.</p>
            </details>
            <small id="directory-status" role="status" hidden></small>
            <details id="device-recovery">
                <summary>Missing a device?</summary>
                <p>Pairing sends the device list automatically. You can search the paired device while the list loads.</p>
                <p>Keep KeeWebX open on the network owner’s device to refresh the list.</p>
                <button type="button" class="secondary" id="refresh-providers">Refresh devices</button>
            </details>
            <p id="storage-status" hidden></p>
        </section>
    </main>
    <script>${script}</script>
</body>
</html>
`;
}
