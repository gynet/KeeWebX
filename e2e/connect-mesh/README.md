# Connect Mesh local prototype

Pair a restricted Connect client, approve one login from an encrypted KDBX 4 vault and fill a
test form. The lab runs on four separate loopback HTTPS origins in a disposable Firefox profile.
All accounts are synthetic. Keep real credentials, browser profiles and Mesh invitations out of
this lab. The disposable owner, login fixtures and test certificates stay out of release builds.

## Which flow to test

For the separate [Sites userscript](../../scripts/connect-sites), run
`node e2e/connect-mesh/sites-firefox.cjs` with the same Firefox, geckodriver
and Violentmonkey variables described below. It opens two synthetic login sites, a protected
chooser and a local Mesh owner on four HTTPS origins. It checks both sites with one pairing.
It runs independently of the demo flow.

Run `node e2e/connect-mesh/sites-firefox.cjs --unified` for the checked-in Connect installer.
The fixture points it at local origins and supplies the App's inline settings slot. It checks
the default Web Tab mode, switching to Mesh, changing modes during an approval, resuming
with the same pairing, site isolation, denial and revocation. Use `--migrate` instead to pair
with the separate Sites adapter first, disable it in Violentmonkey and repeat the checks
with the same identity and permissions in the unified script.

Run `node e2e/connect-mesh/sites-firefox.cjs --reminders` to stop both the directory and the
lookup provider after an authorized query. The lab blocks the synthetic push before dispatch,
reopens the provider with a changed record and checks that denial reads no password.
Run `node e2e/connect-mesh/reminders-browser.cjs` for isolated Chromium and Firefox tests of
IndexedDB key persistence, throttling, cancellation and endpoint expiry. These tests simulate
the push service. They do not demonstrate delivery to a physical phone.

For the [hosted Beta demo](../../scripts/connect-beta), enable **Autofill via Mesh**
in Connect. This switch is off by default. On the demo, choose **Show QR code**.
The network owner scans it under **Mesh → Devices → Add device → Scan QR code**.
Verify the autofill-only role, site and codes. Pairing alone grants no vault access.
The vault owner opens **Mesh → Vaults**, selects the vault name or gear if
collapsed, and checks the browser under **Allow Autofill**. The demo refreshes
the signed directory on pairing and restore. Expand **Devices** to see which
providers signed a readiness reply. **Find logins** searches only live channels.
Every fill requires fresh approval on an unlocked, authorized device. Direct
requests do not need Headless. Use only synthetic entries and separate test profiles.

The loopback fixtures below exercise the protocol independently of the App’s settings.
The default lab uses a separate companion origin and includes legacy delegation tests.
The single-page demo supports direct requests to an authorized App device only.

## Run the checks

Use the repository's Bun and Node dependencies. Build the database workspace if
`core/db/dist/kdbxweb.js` is missing. These checks need no browser.

```sh
bun run --filter @keewebx/db build
bun test ./scripts/connect-beta/build.test.ts
bun test ./shared/mesh/tests/connect.test.ts ./shared/connect/tests/ ./extensions/connect/tests/kdbx-approval.test.ts ./extensions/connect/tests/kdbx-lookup.test.ts ./extensions/connect/tests/mesh-approval.test.ts
bun test --cwd e2e/connect-mesh ./vault.test.ts ./lookup.test.ts ./discovery.test.ts ./aggregation.test.ts ./versions.test.ts ./routing.test.ts ./turn.test.ts ./permissions.test.ts ./headless.test.ts
core/ui/node_modules/.bin/tsc -p e2e/connect-mesh
```

The TURN regression simulates blocked ICE and temporary grants. It exercises the
Mesh fallback, both QR directions, presence, the signed directory and a single
KDBX selection. It does not contact a TURN service.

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

## Check two relay-only browsers

With local coturn (`turnserver`), Bun and Playwright Firefox installed, run

```sh
KEEWEBX_CONNECT_TURN=1 bunx playwright test e2e/core/connect-turn.spec.ts --project=firefox
```

Both browsers suppress direct ICE candidates. The tests use local signaling
and synthetic credentials with a loopback TCP relay.

- The SDK case checks pairing, the first signed list, refresh and a concurrent
  directory exchange and login search.
- The demo case keeps the directory unavailable during the first request.
  The paired owner must sign a readiness reply before the query. A single
  unambiguous reply offers **Request from** directly. Only explicit selection
  and approval permit one password read.
- On reload, a signed list adds a slow member and a silent member. Two devices
  become online with zero account queries before the click. **Find logins**
  reuses those two channels. Partial matches stay read-only.
  **Review available logins** stops the search and shows the available account
  without a version warning. Cancelling at this point must leave the form
  empty and the password read count unchanged.

The loopback demo uses a test installer shim. The Firefox run below exercises
the actual userscript manager.

## Check single-page direct requests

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

The owner first scans a browser QR with **Autofill via Mesh** turned off.
The browser must explain which
setting to enable, clear the QR and offer a fresh attempt without a reset. After
the owner enables autofill, the same tabs retry with a new QR. Both sides compare
codes and the network owner sends the device list. The fixture enables the optional
**Remember this browser** setting, checks the saved pairing, reloads the page and
refreshes the device list without an owner-side button. A separate signed grant
enables account suggestions in the local provider fixture. The browser cancels
one search, selects an account with the keyboard, then gets approval, denial and
approval on separate requests. The pasted invitation checks older fill-only access
and a signed presence reply. Revoking access, replacing a field or changing
the URL during review must leave the form empty and dismiss approval.
Replaying the request marker cannot start a search. The fixture checks that
window messages and synthetic input events contain no login values, and
navigation clears previously filled fields.
Each request needs a new decision. The test checks the actual form fields, clears the demo
and uses **Forget this browser** to verify that the pairing is gone. The [Beta build
tests](../../scripts/connect-beta/build.test.ts) also check that the saved profile
contains only the restricted pairing and provider keys, with no login values.

## Try the separate-origin lab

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
* [The single-provider lookup tests](lookup.test.ts) reopen encrypted KDBX files, then use
  a signed in-memory session with a simulated grant set and approval prompt. Two allowed
  vaults return four logins with the same username. A third stays outside the grant set.
  The tests count protected-value reads before and after selection, denial and an edit.
  The Firefox exercise still covers the existing single-login flow.
* [The discovery tests](discovery.test.ts) exercise signed directory updates, slow and fast
  responders, withdrawal, cached routes with the owner offline and one explicit selection.
  They use synthetic unlocked KDBX vaults, an in-memory transport and simulated grant leases.
  No Headless service participates. Probes must cause zero selections, password reads,
  approvals and deliveries. Mesh host integration separately checks signed grant withdrawal.
* [The aggregation test](aggregation.test.ts) reopens a saved vault on two simulated devices
  and adds an independent vault with the same labels. Five signed matches produce three
  accounts. Withdrawing one lease removes its choices. Only the selected surviving device
  gets a prompt and reads one protected password. Grant leases and transport are simulated.
* [The version tests](versions.test.ts) use signed in-memory sessions, synthetic KDBX saves
  and simulated grant and ancestry data. They delay newer replies, skew entry timestamps,
  delete an entry, disconnect a provider, fork edits and change the selected revision
  during approval. Only the reviewed choice may read a password. The Mesh ancestry tests
  separately verify signed revision graphs with a simulated storage adapter.
* [The routing tests](routing.test.ts) use signed sessions and two synthetic replicas with
  simulated paths. The default and alternate choices each send one selection. Denial, loss,
  timeout and withdrawal must never send a second selection or read a password.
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
* The userscript requires content-world execution and a user gesture. In the separate-origin lab a short-lived ticket
  authenticates the handoff. Only the companion origin stores the private profile. The script
  receives the approved username and password through a private MessagePort.

The browser, manager, installed script, companion and provider must be trusted. A signature
authenticates a peer key. It cannot attest to an active tab. Scripts on the receiving website can
read filled values, and revocation cannot recall a delivered password. The lab does not test
real credentials, external relays, separate physical devices, other managers or the hosted Beta deployment.
