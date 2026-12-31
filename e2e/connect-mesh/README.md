# Connect Mesh local prototype

Pair a restricted Connect client, approve one login from an encrypted KDBX 4 vault and fill a
test form. The lab runs on four separate loopback HTTPS origins in a disposable Firefox profile.
All accounts are synthetic. Keep real credentials, browser profiles and Mesh invitations out of
this lab. The regular Connect installers and Web App startup exclude this experiment.

## Run the checks

Use the repository's Bun and Node dependencies. Build the database workspace if
`core/db/dist/kdbxweb.js` is missing. The first two checks need no browser.

```sh
bun run --filter @keewebx/db build
bun test ./shared/mesh/tests/connect.test.ts ./shared/connect/tests/ ./extensions/connect/tests/kdbx-approval.test.ts ./extensions/connect/tests/mesh-approval.test.ts
bun test --cwd e2e/connect-mesh ./vault.test.ts ./permissions.test.ts ./headless.test.ts
core/ui/node_modules/.bin/tsc -p e2e/connect-mesh
```

For the full run, supply OpenSSL, a compatible Firefox and geckodriver and a locally downloaded
Mozilla-signed Violentmonkey XPI. Use absolute paths. This command runs the KDBX and permission
checks before launching Firefox.

```sh
KX_VM_XPI=/path/to/violentmonkey.xpi \
KX_FIREFOX=/path/to/firefox \
KX_GECKODRIVER=/path/to/geckodriver \
bun run test:e2e:connect-mesh
```

Firefox resolves four reserved `.test` hosts to loopback, accepts a temporary local certificate in
the test profile, blocks external HTTP traffic with a dead proxy and installs the script through
the manager's own confirmation UI. Discovery uses a local WebSocket implementing a small subset
of the Nostr relay protocol. Same-origin fixture endpoints prepare temporary test-device introductions
and signed network and vault state. Each endpoint keeps its own private keys. Actual
Connect pairing, grants, approval, revocation and filling use real WebRTC data channels
and signed sessions. An isolated native Headless service handles delegated requests.

## Check the single-page Beta flow

With the same three environment variables set, run
`node e2e/connect-mesh/firefox.cjs --single-page`. This opt-in check builds the test
page and installer in a temporary directory. The lab substitutes local addresses
in memory, including discovery and STUN, and recalculates the inline script's CSP
hash. No public endpoint, fixed port or existing Firefox profile is required.

Firefox captures the displayed QR as a PNG in either direction. For an Owner
scan, the Mesh image decoder reads the browser screenshot. For a browser scan,
a simulated camera streams the Owner screenshot to the demo's video scanner.
The test checks that the camera stops before code comparison. A separate case
checks the fallback of pasting an Owner invitation.

Both sides compare codes, then the browser waits for its grant automatically.
With the Owner tab closed, the test checks that a Member can approve or deny a
request forwarded by native Headless. Another case revokes the grant from the
Owner during Member review. The test also checks that the demo leaves IndexedDB
and Web Storage empty and clears filled fields on navigation. The default run
keeps the separate-origin direct and delegated checks.

## Try the flow

Append `--demo` to the full command on a desktop with a display.

1. In **App approval**, choose **Invite client**. Copy the invitation to the **Connect client**
   tab and choose **Join for autofill**.
2. Compare the HTTPS site and the codes in both tabs. Choose **Codes match** on both sides
   within two minutes. The invitation is sensitive. Keep it inside the lab.
3. Once the provider says **Listening**, click **Fill with KeeWebX Demo** in **Demo login**.
   Use the first minute of each listening window. Review the site and account in **App approval**
   and choose **Allow once** or **Deny** within 45 seconds of the request.
4. Return to **Demo login** to inspect the fields. The script never submits the form. Reload
   that tab and choose **Listen again** in **App approval** to try another request. Try revoking
   or locking while a prompt is open. A new grant requires a fresh pairing.

Press Enter in the terminal to close the temporary profile. The demo ends after four minutes.

## What the tests verify

* [The provider](provider.ts) uses an actual Mesh owner identity and device directory in
  IndexedDB. The owner signs a separate fill-only membership for a dedicated client key.
  Reopening the provider checks that the ordinary sync roster is still empty. The App checks
  the stored network again before admission, before asking and after approval.
* [The vault fixture](vault.ts) saves and reopens a KDBX 4 file with Argon2id. The account has
  a protected password and an unrelated private field. Decoys cover another host, subdomain,
  scheme and port. Only a unique eligible login on the exact HTTPS origin can be approved.
* [The permission tests](permissions.test.ts) use an in-memory channel with real signing and
  KDBX access. They attempt unauthorized operations on an authenticated connection, including
  listing, database and backup access, sync and role changes. They count protected-value reads,
  exercise revocation during approval and retry the old admission after the same key rejoins.
* [The Headless tests](headless.test.ts) create a temporary node profile, signed roster and
  separate Vault Owner. A native WebRTC run uses local STUN and simulated discovery, exchanges
  the authorization through separate pairings and disconnects the owner before requesting a
  login. It inspects the frames arriving at Headless and counts protected KDBX field reads.
  Ordered in-memory channels cover denial, extra selectors, expired access, unpairing, cancellation
  and signed withdrawal during approval. The test hosts simulate user decisions.
* [The Firefox run](firefox.cjs) compares codes, checks the non-exportable client key and reuses
  the paired profile across requests. It exercises consent, refusal, cross-origin form actions,
  navigation, input replacement, account substitution, entry edits, revocation, lock and a change
  to the persisted network while approval is pending. It checks actual field values separately
  from delivery receipts. Direct approval ends with a network exit in the disposable store.
* The delegated run opens the Member on a separate origin, closes the owner tab after
  grant delivery and checks the Headless query and forward counts. Approval fills both
  fields once. A second attempt must not reach Headless. Denial and owner revocation
  during an open prompt both leave the form empty. Use `node e2e/connect-mesh/firefox.cjs
  --delegated` with the same environment to isolate this flow. The browser fixtures
  exercise the App approval APIs with a synthetic vault and test controls. The opt-in
  [hosted Beta UI](../../scripts/connect-beta) has separate adapter and settings tests.
* The userscript requires content-world execution and a user gesture. A short-lived ticket
  authenticates the handoff. Only the companion origin stores the private profile. The script
  receives the approved username and password through a private MessagePort.

The browser, manager, installed script, companion and provider must be trusted. A signature
authenticates a peer key. It cannot attest to an active tab. Scripts on the receiving website can
read filled values, and revocation cannot recall a delivered password. The lab does not test
real credentials, external relays, separate physical devices, other managers or the hosted Beta deployment.
