import { betaCompanion, betaLogin } from '../../extensions/connect/client/userscript/mesh/build';

const pages = {
    join: {
        title: 'Pair this browser',
        description: 'Allow one login on the test site. This browser gets no database or backup access.',
        content: `<output aria-live="polite">Waiting for an invitation</output>
        <section>
            <label for="invitation">Private invitation</label>
            <p>On the vault owner’s device, choose <strong>Invite browser</strong>. Paste the invitation here.</p>
            <textarea id="invitation" rows="2" maxlength="512" spellcheck="false" autocomplete="off"
                autocapitalize="off" placeholder="Paste invitation" disabled></textarea>
            <div class="actions">
                <button type="button" id="join" disabled>Pair browser</button>
                <button type="button" id="forget" class="secondary" disabled>Forget pairing</button>
            </div>
        </section>
        <section id="compare" hidden>
            <h2>Compare both codes</h2>
            <p>Continue only if the owner’s device shows the same code and login site.</p>
            <code></code>
            <div class="actions">
                <button type="button" id="matches">Codes match</button>
                <button type="button" id="reject" class="secondary">Cancel</button>
            </div>
        </section>
        <section>
            <h2>Authorize one fill</h2>
            <ol>
                <li>On the trusted Member’s device, select <strong>Receive one request</strong>.</li>
                <li>After pairing, choose <strong>Receive authorization</strong> here. Ask the owner to select <strong>Authorize one attempt</strong>.</li>
                <li>When ready, keep this tab open and <a href="${betaLogin}/" target="_blank" rel="noopener noreferrer">open the test login</a> in this browser. The authorization lasts two minutes.</li>
            </ol>
            <button type="button" id="receive" hidden>Receive authorization</button>
        </section>
        <p class="note">Forgetting removes this browser’s pairing. To revoke a pending authorization, the owner must use <strong>Revoke on Headless</strong>.</p>`
    },
    companion: {
        title: 'Approve one login',
        description: 'On the trusted Member’s device, review the site and account. Approve only a request you started.',
        content: `<output aria-live="polite">Checking request</output>
        <section>
            <p>After approval, return to the test login to check both fields. KeeWebX will not submit the form.</p>
            <button type="button" class="secondary" id="cancel" disabled>Cancel and close</button>
        </section>
        <p class="note">To start a new attempt, <a href="/join" target="_blank" rel="noopener noreferrer">pair this browser</a> in a separate tab.</p>`
    },
    login: {
        title: 'Test a single login',
        description: 'Leave both fields empty. Choose Fill with KeeWebX (Beta), then review the request on the trusted Member’s device.',
        content: `<form action="/" method="post" autocomplete="off">
            <label for="username">Username</label>
            <input id="username" autocomplete="username" spellcheck="false" autocapitalize="off">
            <label for="password">Password</label>
            <input id="password" type="password" autocomplete="current-password">
        </form>
        <p class="note">This form does not submit. Keep the <a href="${betaCompanion}/join" target="_blank" rel="noopener noreferrer">pairing tab</a> open while testing.</p>
        <p class="missing">No fill button? Enable the KeeWebX Connect Mesh Beta userscript in Violentmonkey for Firefox, then reload this page.</p>`
    }
};

export function page(name: keyof typeof pages, csp: string, integrity: string) {
    const { title, description, content } = pages[name];
    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="referrer" content="no-referrer">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title} · KeeWebX Connect Beta</title>
    <link rel="icon" type="image/svg+xml" href="/icon.svg">
    <link rel="stylesheet" href="/styles.css">
    ${name === 'login' ? '' : `<script defer src="/client.js" integrity="${integrity}"></script>`}
</head>
<body data-page="${name}">
    <header>
        <img src="/icon.svg" width="32" height="32" alt="">
        KeeWebX Connect <span>Beta</span>
    </header>
    <main>
        <h1>${title}</h1>
        <p>${description}</p>
        <p class="scope">Login site <bdi id="site">${betaLogin}</bdi></p>
        <p class="warning"><strong>Use synthetic data only.</strong> The login page can read filled values. Never use a real password.</p>
        ${content}
    </main>
</body>
</html>
`;
}
