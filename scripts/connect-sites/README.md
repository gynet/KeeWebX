# KeeWebX Connect for Sites · Firefox preview

For regular installation use the [unified Connect userscript](../../extensions/connect/client/userscript)
and select Mesh (Beta). Disable the standalone Sites script when upgrading. This
directory also supports testing the original adapter and upgrade path.

Use a separate Mesh, a test browser profile and synthetic credentials. This is a development build.
The demo installer keeps its existing permissions. Installing Sites separately lets Violentmonkey run
the form adapter on top-level HTTPS pages. Inspect that access before installing.

## Pair and fill

1. On the network owner, open an unlocked test vault. Turn on **Connect → Autofill via Mesh**.
   Install **KeeWebX Connect for Sites** from the matching Beta build in Firefox with Violentmonkey.
   Reload the test website. Keep the default content injection mode.
2. Click the floating blue key. Drag it to move it, or focus it and press **Home** to reset its position.
   The default position is the bottom right. Check the browser address bar for the trusted
   KeeWebX window and verify the displayed site. Choose **Pair this browser**. On the network owner,
   open **Mesh → Devices → Add device**, scan the QR, check the HTTPS sites scope and autofill-only role,
   then confirm the same comparison code on both devices.
3. In **Mesh → Vaults**, grant this browser autofill access to the test vault. Set the entry's
   primary URL to an HTTPS URL for the exact site. Paths may differ. Subdomains and non-default
   ports have separate results. The demo keeps its full-path restriction.
4. Choose **Find logins**. On subsequent visits, including on another website, click the key to
   search without pairing again. Select a login and check the site and account on the named,
   unlocked device. Approve that single request. Check the filled fields and
   sign in yourself. KeeWebX never submits the form. **The website can read filled values.**
5. The picker closes after the form confirms both fields were filled. To cancel, click the × or
   close the picker. Only one request can use the picker at a time in a browser storage partition.
   Finish or cancel the original request before starting one from another tab.

If all lookup channels stay silent for five seconds, even with reminders enabled, Connect
rechecks the form and pairing before one retry. It reuses a device list verified during this
search, or refreshes the list if the directory was silent too. A failed verification or an
empty device list stops the search. The retry allows eight seconds of silence within the
original 60-second deadline. It never sends a reminder, selects an account or approves a fill.

The gear opens **Settings**. Opening it ends a search and clears its results. Use **Back** and
**Find logins** to start a fresh search. Connection details and relay consent live here. Under
**Pairing**, choose **Forget pairing…** and confirm to remove the local key. Remove the browser
in **Mesh → Devices** to revoke network access.

One Firefox profile uses one of the eight Connect slots across HTTPS sites, provided the picker
has the same browser storage. Private windows, separate Firefox containers and cleared storage
may require separate pairing. An older **This site only** pairing stays valid only at its original
site. Pair once on another site to create a new browser identity and explicitly grant vault access.
Old grants stay separate. Remove obsolete clients in Mesh when you no longer need them.

The picker closes when the sign-in page changes, the picker is hidden or the request expires.
If a form check fails, close the picker, address the indicated problem and click the key again.
A small badge or a separate unrendered form can coexist with the login. Additional password
fields in the same form, visible competing forms and large obstructions block filling.
Reopen from the original site if the form changes. Both fields must be visible and empty.
Native forms must POST to their own HTTPS origin. A JavaScript sign-in panel without a form
must contain one clearly identified username and password pair and one visible sign-in button.
KeeWebX cannot verify where the site's JavaScript sends values. Approve only a trusted origin.
KeeWebX never clicks the sign-in button or changes consent checkboxes. Frames, IP addresses, KeeWebX
domains, blocked popups, isolated openers and many multi-step or federated logins are unsupported.

## Optional reminders

Use the matching Beta app and Sites 0.1.0-beta.6 in Firefox with Violentmonkey. Install the update
manually and reload the sign-in page. A paired Sites browser keeps its identity in the same profile.

1. Allow autofill for a test vault. Open the vault and choose **Find logins** once while both clients are connected.
2. On the receiving device, open **Mesh → Devices**, select the gear beside that Connect browser
   and choose **Enable reminders on this device**. On iPhone, use the Home Screen app.
   **Test notification** only checks local display.
3. Find logins again while online to share the subscription with this browser. If the picker is
   retrying after a silent scan, you can wait or select **Remind** for a device already in
   the verified directory. The button hides during negotiation. Selecting a device keeps its
   pending connection and stops the other probes. If both scans finish without reaching a device,
   **Find logins again** starts a fresh search without sending a notification. Keep the picker and form open.
   Unlock KeeWebX. If the device finds one current match, it shows the approval directly.
   Check the site and account on that device. When several logins match or a version needs
   review, choose a result in the picker first. Declining never tries another copy.
4. Turn reminders off for this browser to unsubscribe. Remove the browser to revoke its access.

The notification contains no account, site, vault or approval token. A push service can see
the endpoint, sender, timing and network address. A successful response only means the service
accepted the request. The pending request stays in the picker. Discovery starts in parallel
with delivery, so opening KeeWebX yourself also works until the original search expires.
The picker rechecks the form, pairing and live device before requesting a login. Offline changes
to access take effect as they reach each peer. A queued reminder cannot authorize a fill.

The receiving worker shows a notification immediately. It can also send a short-lived local
hint to an existing app window. The app verifies the sending worker against the browser's
active subscription. This can shorten a transport retry. Only a visible, unlocked app with
an authorized lookup and **Relay only** enabled can use it to warm a relay pass. A suspended
or closed app may still need a tap and unlock before any connection can start.

The trusted picker stores a separate non-exportable signing key per receiver. It shares a short-lived
authorization and a validated endpoint with the isolated script on the picker origin only. The
script can send one empty POST to an approved Apple, Mozilla or Google endpoint. It omits cookies
and rejects redirects. The login page receives no notification port. A signed receipt suppresses
fallback. Without a receipt, a selected device with a confirmed subscription may be reminded once
after 2.5 seconds. Bindings expire after at most seven days without renewal. Send attempts are
limited to one per receiver every 30 seconds, even across tabs. Each picker can send one
reminder, including a failed delivery attempt. You can search again in the same picker.
To send another reminder, reopen the picker from the sign-in page.

## Trust boundaries

- Loading the launcher does not query a vault. A user click opens the trusted picker. The adapter
  checks the popup origin and source, and the isolated userscript verifies a short-lived ticket
  before transferring a private message port. GM storage holds a random ID, digest and expiry.
  The launcher and verified picker renew a short lease with a random ID to avoid duplicate windows.
  A Web Lock on the picker origin protects against simultaneous requests while tabs catch up.
  After a crash, the lease expires in at most eight seconds. Dragging stores only two relative
  coordinates under a hash of the origin. This keeps positions separate between sites. Home removes that preference.
- With relay enabled, a paired hosted picker may cache one encrypted TURN pass in its own IndexedDB.
  It binds the pass to this pairing and provider. The browser key is non-exportable, but scripts
  running on the trusted origin can use it. The original expiry never extends. Passes with 165
  seconds or less remaining cannot start a new connection. Turning off relay or forgetting
  the pairing clears the cache. The form adapter never receives a pass.
- The picker holds a non-exportable browser signing key and the paired directory in the Beta
  origin's IndexedDB. Keep that origin, Firefox and the userscript manager trusted. Scripts on the
  trusted origin may be able to use the key. The destination can imitate an icon or display fake
  instructions. Never enter a master password or a comparison code on the destination.
- A browser signature proves which client made a request. The trusted adapter supplies the
  current origin from a browser message whose source and ticket match the original window.
  A compromised client could claim a different site and request matching account metadata.
  Only grant access to trusted browsers. Check the exact origin on the approving device.
- Account choices stay in the picker. The site adapter receives only the approved fields.
  It rechecks the original page, fields and form destination before writing. The approval device
  rechecks authorization and the selected entry version. No vault file, backup or database key
  is sent to this client. An offline device may hold unseen changes.

## Local checks

Run from the repository root with workspace dependencies installed.

```sh
bun test scripts/connect-sites/ scripts/connect-beta/build.test.ts extensions/connect/tests/launcher-*.test.ts
bun test shared/connect/tests/sites-scope.test.ts shared/mesh/tests/connect.test.ts
bun test extensions/connect/tests/lookup-concurrency.test.ts
KX_VM_XPI=/path/to/violentmonkey.xpi \
KX_FIREFOX=/path/to/firefox \
KX_GECKODRIVER=/path/to/geckodriver \
node e2e/connect-mesh/sites-firefox.cjs
```

The Firefox test uses local HTTPS fixtures, synthetic KDBX data and a disposable profile.
It pairs once, verifies the same non-exportable key on two login origins and checks approval,
refusal, revocation, a forged opener, duplicate windows, reopening and unsafe forms. It does not
certify public websites or a hosted TURN service. Use the same environment with `sites-firefox.cjs --reminders`
for offline recovery and denial. Use `sites-firefox.cjs --measure-reminder` to time the
single-match path with a simulated five-second wake, one approval and a real test form.
This measures local recovery, not delivery by a push service. Use `sites-firefox.cjs --retry` for separate 6.1-second interruptions
of all discovery traffic and of the lookup listener alone,
and with `inline-isolation.cjs` for the inert in-page UI experiment.
In that experiment, a destination can read labels in ordinary page content. A closed shadow
root hides labels from the tested page APIs but cannot prevent a page from covering a button
and misleading the user about what they clicked. Keep account selection and sending reminders
inside the trusted window.

The opt-in Web build uses `KEEWEBX_NEW_EXTENSION=1 KEEWEBX_CONNECT_MESH_BETA=1`.
It emits `/connect/keewebx-connect-sites.user.js` and `/connect/fill.html` together.
Standalone assets can be inspected with `bun scripts/connect-sites/build.ts <empty-directory>`.
Keep the exact HTML hashes, no-store policy, frame denial and popup opener relationship.
Static builds support direct connections. A hosted build can inject the existing relay provider
using the dedicated `onConnectRelayPage` guard. Relay requires consent on both devices.
**Direct only** is the default. Choose **Use relay if direct connection fails** for fallback.
For networks where direct connections regularly fail, select **Relay only**.
The picker can prepare a relay pass when you send a reminder in this mode. The initial
discovery exchange still runs, but no direct connection is used. Relay failure ends the
attempt. The picker and demo share this preference in the same browser storage,
independent of the Mesh app settings.
Keep the demo message bridge restricted to `onDemoPage`. Install updates manually.
