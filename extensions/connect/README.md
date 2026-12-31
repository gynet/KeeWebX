# KeeWebX Connect

Connect is one feature with two independently built sides. Its network contract lives in
[the shared Connect SDK](../../shared/connect).

| Area | Owns |
| --- | --- |
| [App](app) | Settings, prompts, session controls and App-side authorization |
| [App server](server) | Compatibility protocol and access to unlocked vault sessions through the App |
| [Bridge](bridge) | Existing handoff pages and worker |
| [Browser client](client) | Chrome, Edge and Firefox packaging, background and content adapters |
| [Userscript](client/userscript) | Existing installer, script-manager storage and transport adapters |
| [Autofill](client/autofill) | Shared DOM targeting, write guards and preferences |
| [Diagnostics](diagnostics) | Shared diagnostic event definitions |

The editor imports `@keewebx/connect`. App components reach the existing server via its public
entry point. A client cannot import App models, vault code or the provider. Client implementations
share the SDK and autofill helpers rather than importing each other's internals. The repository's
`bun run check:boundaries` checks these constraints.

## Builds and releases

* App settings, approval UI and server changes ship with the Web App.
* Browser packages use their own manifests and build commands in [client](client).
* The installed userscript has its own version. A change to its shipped sources requires rebuilding
  its checked-in installer. The Web App also distributes this file. Preserve its identity metadata
  and test an old client against a new App when changing the shared contract.
* The SDK is an internal workspace. Release each affected consumer when a shared implementation
  changes. Adding a protocol requires positive negotiation or a separate versioned entry point.

## Experimental Mesh fill

Connect lists `core.mesh` as an optional bundled dependency. The shared `@keewebx/mesh`
library supplies protocol code to the prototype at build time. The existing browser connection
switch, saved choices and Legacy protocol work with Mesh disabled or absent. Opening Connect
never starts device sync or joins a network. No extra Marketplace package is required.

The settings panel checks Mesh 0.2.0 or later, its identity, transport and membership
capabilities, and this device's saved membership. If the profile cannot be read, access stays
blocked until a successful check. Bringing the window back into focus retries a failed check.
Joining Mesh does not authorize a password request. The [Userscript Beta](../../scripts/connect-beta)
requires an opt-in Web build and a separate test Mesh. Use synthetic accounts only.
The installer and the test form share the Beta App's host. QR pairing has not yet
been deployed to the public Beta site.

Each provider binds a session to its own device's Mesh lifetime. Disabling Mesh, leaving the
network or losing local permission cancels pending approvals on that device. Rejoining requires
a fresh session. An offline owner does not interrupt an already authorized independent Member.
Use the signed withdrawal flow to revoke a delegation on other devices.

The [local browser lab](../../e2e/connect-mesh) uses four separate HTTPS origins. It exercises
Mesh pairing over WebRTC and a synthetic encrypted KDBX 4 database. Keep real credentials and
personal Mesh profiles out of the lab. The default Web build omits the approval panel and the regular installers keep their existing identities.

### Pair once per owner session

1. The [provider](app/mesh/owner.ts) uses the Network Owner's Mesh directory and identity.
   The host selects one unlocked database it is authorized to serve. Network ownership alone
   gives no access to a vault.
2. In the Beta preview, the owner opens **Connect**, selects the unlocked
   test vault, chooses **Check access** and selects a Headless node and trusted Member.
3. Either side can choose **Show QR code**. If the requesting browser shows the
   code, the owner chooses **Scan browser QR** in Connect. If the owner shows the
   code, the browser user chooses **Scan owner QR** on the demo page. Scanning
   requires camera support and permission. For manual pairing, the owner chooses
   **Show QR code** and expands **Invitation** below the code. Paste that invitation
   under **Enter invitation instead** in the requesting browser.
4. Check the site and comparison code on both devices. Confirm on both only if they
   match. The preview keeps the client key in the tab for one request. Resetting or
   reloading requires pairing again.
5. Whichever device displays the invitation, the owner signs a
   [restricted membership](../../shared/mesh/src/connect.ts) for that client
   and origin. The client stays outside the sync device roster. Its only permission is `fill`.
   It cannot list entries, download a database or backup, sync, or admit other devices.

Direct fills require the owner to be online with the selected vault unlocked. Locking that
vault or closing the provider ends the direct session. Pair again for a fresh direct grant.

### Let a trusted Member approve while the owner is offline

The prototype also supports [one delegated fill](../../shared/connect#live-member-approval).
While online, the owner selects one paired client, site, vault, forwarding node and Member.
Both the client and the Member must be reachable during this setup. The owner can then go
offline. The protocol allows up to 15 minutes. The Beta App limits each authorization
to two minutes and one attempt.

The [Member](app/mesh/member.ts) needs the selected database unlocked, current read and
forward permissions from its Vault Owner, and explicit local permission to serve this request.
The Member reviews the site and account and approves or denies the request. The client gets
one login only after approval. If no eligible Member responds, the request ends. Headless
cannot unlock the database, answer from backups or save a password for the next request.

The Beta panel requires the same device to be Network Owner and Vault Owner and an
accepted two-way share with the Member. A signed one-session permission never expands
the underlying sync grant. Closing the owner panel ends its local session. Use **Revoke on
Headless** and wait for acknowledgment to withdraw a pending delegation before expiry.
The automated Firefox lab covers direct and delegated fills. Direct approval is lab-only.

### Approve each fill

The [preview script](client/userscript/mesh/demo.ts) runs only on the exact Beta test
page. One trusted click opens a private `MessagePort` to the in-page Mesh client. The
script receives no private key, vault, backup or general site permission. It rechecks
the empty fields and destination before filling and never submits the form.

The [KDBX adapter](app/mesh/kdbx.ts) requires a unique eligible entry. For the Beta host
it requires the literal URL `https://beta.keewebx.app/connect/demo.html`. Other accounts
on that host are ineligible. The Member reviews the site and account before the adapter
reads the protected password.

The [cross-origin lab](../../e2e/connect-mesh) also exercises a separate
[companion](client/mesh) on local test origins. That variant uses a profile in its own
IndexedDB and a 45-second single-use ticket in script-manager storage. It matches
exact HTTPS origins including non-default ports. Only the local lab builds this variant.

### Trust boundaries

Trust the browser, script manager, Beta App and approving devices. The preview shares
the App's origin and storage boundary. A URL check limits eligible entries but cannot
isolate same-origin scripts. Code running in the client can use a non-exportable key
while it is live. A device signature cannot prove which tab is active. The receiving
page can read filled values. Revocation cannot recall a delivered password.
