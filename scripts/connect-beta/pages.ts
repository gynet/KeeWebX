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
        <p id="missing"><a href="/connect/keewebx-connect-mesh.user.js" target="_blank" rel="noopener noreferrer">Install the test userscript</a> in Violentmonkey for Firefox, then reload this page.</p>
        <div class="progress">
            <output id="output" aria-live="polite">Waiting for an invitation</output>
            <button type="button" class="secondary" id="reset">Reset</button>
        </div>
        <section id="pair">
            <label for="invitation">Private invitation</label>
            <p>In KeeWebX Connect, choose <strong>Invite browser</strong>. Paste the invitation below.</p>
            <textarea id="invitation" rows="2" maxlength="512" spellcheck="false" autocomplete="off"
                autocapitalize="off" placeholder="Paste invitation"></textarea>
            <button type="button" id="join">Pair browser</button>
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
