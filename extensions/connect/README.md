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

The [local browser lab](../../e2e/connect-mesh) uses three separate HTTPS origins. It exercises
Mesh pairing over WebRTC and a synthetic encrypted KDBX 4 database. Keep real credentials and
personal Mesh profiles out of the lab. The regular installers and Web App startup exclude this
experiment.

### Pair once per owner session

1. The [provider](app/mesh/owner.ts) uses the Network Owner's Mesh directory and identity.
   The host selects one unlocked database it is authorized to serve. Network ownership alone
   gives no access to a vault.
2. Copy the invitation into a standalone [companion](client/mesh) enrollment tab. Check the target
   site, compare the codes and approve on both sides. The companion creates a dedicated signing key and
   [stores its profile](client/mesh/profile-store.ts) in its own IndexedDB, keyed by HTTPS origin.
3. The owner signs a [restricted membership](../../shared/mesh/src/connect.ts) for that client
   and origin. The client stays outside the sync device roster. Its only permission is `fill`.
   It cannot list entries, download a database or backup, sync, or admit other devices.

The owner must be online with the selected vault unlocked. Revoking a member cancels its pending
requests. Locking the vault or closing the provider ends all grants in that session. The companion
may still have a profile, but it must pair again. Headless serving and offline fill are unsupported.

### Approve each fill

On a user click, the [restricted userscript](client/userscript/mesh) opens the companion.
The scripts check the opener, browser-reported origin and a single-use ticket valid for up to
45 seconds. Only the ticket goes into script-manager storage. The companion uses the paired
profile to request one fill over Mesh.

The [KDBX adapter](app/mesh/kdbx.ts) requires a unique eligible entry whose primary URL has the
exact HTTPS origin, including any non-default port. A sibling domain, a subdomain or another
port requires its own grant. The owner reviews the site and account before the adapter reads
the protected password. The companion passes only the approved username and password to the
userscript over a private `MessagePort`. The script rechecks the original form, destination and
account before writing and never submits the form.

### Trust boundaries

The lab assumes a trusted browser, script manager with content-world isolation, installed
script, companion and provider. The login page receives no private key. Code running on the
companion origin could still use its non-exportable key to sign requests. CORS does not authorize
Mesh requests, and a valid peer signature cannot prove which tab is active. The receiving page
and its scripts can read filled values. Revocation cannot recall values already sent.
