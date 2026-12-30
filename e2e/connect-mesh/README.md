# Connect Mesh local prototype

This fixture exercises the [Connect SDK](../../shared/connect), App approval adapter and a separate,
synthetic-only userscript. It never opens a real vault. The distributed Connect installer excludes
this experiment. Keep the lab isolated from any real login and do not broaden its match patterns.

## Run locally

Use the repository's Bun and Node dependencies, OpenSSL and a compatible Firefox and geckodriver.
Supply a locally downloaded Mozilla-signed Violentmonkey XPI. Use absolute executable and file paths.

```sh
bun test shared/connect/tests extensions/connect/tests/mesh-approval.test.ts
core/ui/node_modules/.bin/tsc -p e2e/connect-mesh
KX_VM_XPI=/path/to/violentmonkey.xpi \
KX_FIREFOX=/path/to/firefox \
KX_GECKODRIVER=/path/to/geckodriver \
bun run test:e2e:connect-mesh
```

The runner creates a temporary Firefox profile, maps three reserved .test names to loopback,
accepts the temporary local certificate in that profile, blocks external HTTP traffic with a dead
proxy and installs the test script through the manager's own confirmation UI. No existing profile,
API token, public signaling service or TURN grant is needed.

For a single interactive request, append `--demo` to the command above on a desktop with a display.
Click **Fill with KeeWebX Demo**, review the site and account in **App approval**, and choose
**Allow once** or **Deny**. Check **Demo login** for the result. Start within a minute of launch
and decide within 45 seconds of clicking. Press Enter in the terminal to close the temporary profile.
Each run starts fresh. The fixture never submits the form.

The eight scenarios cover a cross-origin form action, approval, denial, lock during approval,
an edited entry, password input replacement, account substitution during input and a reload during
approval. The test checks the signed transport receipt separately from the values in the actual DOM.
A synthetic click cannot start a request. The script stays inactive unless the manager reports
content-world execution via `GM_info.injectInto`.

## What this proves

* Each disposable client and provider generates its own non-exportable signing key. The fixture
  exchanges their public pins and a one-use route in place of enrollment. It is a trusted test
  coordinator. It does not exercise the real network owner's admission flow.
* A local WebSocket simulates discovery. The actual session uses the browser WebRTC transport,
  channel bindings and the shared Mesh signature implementation. No cloud service is contacted.
* The site script uses only a short-lived GM ticket. The isolated script on the companion origin
  checks the opener, browser-reported origin, ticket and port. It forwards a private MessagePort to
  the companion on that origin. Credentials never travel via GM storage or a window broadcast.
* The App shows one synthetic account and the exact origin, requiring a fresh decision. After the
  response, the companion waits for signed receipt confirmation. The site adapter rechecks the
  original form and destination before each write. It never submits the form.
* This assumes trusted browser, script manager, installed script and companion code. A signature
  authenticates the peer, not the active tab. The destination page can read credentials once filled.
  A manager that runs scripts inside the page world is outside this experiment's trust model.

The test does not establish safety for real credentials, other script managers, devices, background
delivery, Headless providers, account discovery or production enrollment. Never give the lab a
real Mesh identity, change its fixture source to a live vault or publish its generated installer.
