# KeeWebX Connect for Sites · Firefox preview

Use a separate Mesh, a test browser profile and synthetic credentials. This is a development build.
The demo installer keeps its existing permissions. Installing Sites separately lets Violentmonkey run
the form adapter on top-level HTTPS pages. Inspect that access before installing.

## Pair and fill

1. On the network owner, open an unlocked test vault. Turn on **Connect → Autofill via Mesh**.
   Install **KeeWebX Connect for Sites** from the matching Beta build in Firefox with Violentmonkey.
   Reload the test website. Keep the default content injection mode.
2. Click the blue KeeWebX key at the bottom right. Check the browser address bar for the trusted
   KeeWebX window and verify the displayed site. Choose **Pair this site**. On the network owner,
   open **Mesh → Devices → Add device**, scan the QR, check the site and autofill-only role,
   then confirm the same comparison code on both devices.
3. In **Mesh → Vaults**, grant this browser autofill access to the test vault. Set the entry's
   primary URL to an HTTPS URL for the exact site. Paths may differ. Subdomains and non-default
   ports are separate. The demo keeps its full-path restriction.
4. Choose **Find logins**. On later visits, clicking the key starts the search. Select a login
   and approve that single request on the named, unlocked device. Check the filled fields and
   sign in yourself. KeeWebX never submits the form. **The website can read filled values.**
5. To cancel, click the × or close the picker. **Pairing settings → Forget this site** removes
   the local pairing. Remove the browser in **Mesh → Devices** to revoke it on the network.

The preview uses one signed Connect membership per origin. Each consumes one of the eight
browser slots. A session ends on navigation, a hidden picker, cancellation or expiry.
Reopen from the original site if the form changes. Only a visible, unambiguous empty username
and password form posting to its own HTTPS origin is supported. Frames, IP addresses, KeeWebX
domains, blocked popups, isolated openers and many multi-step or federated logins are unsupported.

## Trust boundaries

- Loading the launcher does not query a vault. A user click opens the trusted picker. The adapter
  checks the popup origin and source, and the isolated userscript verifies a short-lived ticket
  before transferring a private message port. GM storage holds a random ID, digest and expiry.
- The picker holds a non-exportable per-site signing key and the paired directory in the Beta
  origin's IndexedDB. Keep that origin, Firefox and the userscript manager trusted. Scripts on the
  trusted origin may be able to use the key. The destination can imitate an icon or display fake
  instructions. Never enter a master password or a comparison code on the destination.
- Account choices stay in the picker. The site adapter receives only the approved fields.
  It rechecks the original page, fields and form destination before writing. The approval device
  rechecks authorization and the selected entry version. No vault file, backup or database key
  is sent to this client. An offline device may hold unseen changes.

## Local checks

Run from the repository root with workspace dependencies installed.

```sh
bun test scripts/connect-sites/build.test.ts scripts/connect-beta/build.test.ts
bun test extensions/connect/tests/lookup-concurrency.test.ts
KX_VM_XPI=/path/to/violentmonkey.xpi \
KX_FIREFOX=/path/to/firefox \
KX_GECKODRIVER=/path/to/geckodriver \
node e2e/connect-mesh/sites-firefox.cjs
```

The Firefox test uses local HTTPS fixtures, synthetic KDBX data and a disposable profile.
It checks installation, pairing, repeat use, approval, refusal, revocation, form rejection and
isolation. It does not certify public websites or a hosted TURN service.

The opt-in Web build uses `KEEWEBX_NEW_EXTENSION=1 KEEWEBX_CONNECT_MESH_BETA=1`.
It emits `/connect/keewebx-connect-sites.user.js` and `/connect/fill.html` together.
Standalone assets can be inspected with `bun scripts/connect-sites/build.ts <empty-directory>`.
Keep the exact HTML hashes, no-store policy, frame denial and popup opener relationship.
Static builds support direct connections. A hosted build can inject the existing relay provider
using the dedicated `onConnectRelayPage` guard. Relay requires consent on both devices.
Keep the demo message bridge restricted to `onDemoPage`. Install updates manually.
