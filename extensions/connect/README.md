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

[One userscript](client/userscript) provides Web Tab by default and an opt-in
Mesh (Beta) picker in Firefox with Violentmonkey. Only one requester runs per
login tab. Each method checks its own grants, even after a switch.

## Builds and releases

* App settings, approval UI and server changes ship with the Web App.
* Browser packages use their own manifests and build commands in [client](client).
* The installed userscript has its own version. A change to its shipped sources requires rebuilding
  its checked-in installer. The Web App also distributes this file. Preserve its identity metadata
  and test an old client against a new App when changing the shared contract.
* The SDK is an internal workspace. Release each affected consumer when a shared implementation
  changes. Adding a protocol requires positive negotiation or a separate versioned entry point.

## Autofill via Mesh (Beta)

Use a separate test Mesh and **synthetic credentials only**. Two Firefox installers have
different site permissions. The [demo installer](../../scripts/connect-beta) runs only
on the [Beta demo](https://beta.keewebx.app/connect/demo.html). The separate
[Sites preview](../../scripts/connect-sites) adds a floating key on eligible HTTPS pages.
It requires an explicit install and a matching Beta build. Installing the demo never
grants access to other sites. Neither flow needs Headless for direct autofill.

Connect declares `core.mesh` as an optional bundled dependency. The regular browser
connection, existing installer and Legacy protocol keep working without Mesh. In an
opt-in Beta build with Mesh installed, **Connect → Autofill via Mesh** is off by default.
Enabling it allows the App to handle requests after it verifies Mesh membership.
It does not create a network or grant access to any vault.

### Provider and requester

The App side of Connect is an **autofill provider**. It checks for one matching
login in an authorized, unlocked vault and asks the user to approve the request.
The browser client is the **requester**. The demo talks to the provider over
Mesh and hands the approved fields to the userscript for filling. Mesh handles
device identity, membership and transport. A browser on the device list still
needs a separate grant from the vault owner.

### Three separate permissions

| Decision | Who controls it | Effect |
| --- | --- | --- |
| **Mesh → Devices → Add device** | Network owner | Scan the browser QR. Check the autofill-only role, site scope and full code, then confirm on both devices. |
| **Manage autofill access** | Original vault owner | Select an open, saved vault after pairing or under **Mesh → Devices → Mesh members**. The same permission appears under **Mesh → Vaults → Allow autofill requests**. |
| **Allow once** | Person using an authorized, unlocked device | Review the browser, site and account on every request. Only the selected login is released. |

The [restricted membership](../../shared/mesh/src/connect.ts) binds a browser key to its
scope and the `fill` role. Sites pairs once for the browser profile. Every lookup and approval
is pinned to one exact HTTPS origin. Older single-site grants remain restricted to their site.
Connect browsers appear in the same **Mesh members** list
with **Paired** and **Autofill only** labels. They cannot enumerate entries, receive
vaults or backups, sync data or manage the network. The network owner cannot
authorize a vault owned by another device.

**Manage autofill access** shows open, saved vaults on this device. The vault
owner can change the same grant here or in **Vaults**. Shared copies show
read-only availability. An unavailable copy does not imply that the owner
revoked access. **Vault settings** opens the other sync and backup controls.

The [Mesh host](../keewebx-mesh/autofill-host.ts) checks the saved grant and the
underlying vault share. After permissions reach an authorized Member, it can approve
requests directly while the owner is offline. Keep the approving App visible and the
vault unlocked. The [listener](app/mesh/autofill-listener.tsx) rechecks access during approval
of one selected login. For the hosted demo, the [KDBX adapter](app/mesh/kdbx.ts) requires
the exact URL `https://beta.keewebx.app/connect/demo.html` in the primary URL field
for this test. This keeps other logins on the same host out of the demo. A domain alone,
an extra slash, a query or a fragment will not match. Use a single synthetic login.
When a request cannot be filled, the unlocked App explains missing access, no eligible
login or multiple matches locally. The browser receives the same denial for all three.

Pairing sends the public keys of eligible devices automatically. If a device is missing, keep
the network owner's App open with Mesh autofill enabled and choose **Refresh devices**
in the browser. Refreshing the list does not grant vault access. The browser can
check each paired device with a signed probe that carries no site or login data.
An online reply confirms reachability only. The selected device checks vault
access and looks for a matching entry when it receives the actual request.

Uncheck the browser in a vault to withdraw its permission. The network owner can remove
the browser in **Mesh → Devices**. Changes take effect on other devices when received.
Disabling the feature stops local approvals. Transferring network ownership or leaving
the network clears the affected local Connect authorizations.

The network owner sends a signed, recipient-specific list of browser admissions.
Each vault owner signs a separate decision for the authorized two-way copies it
has at grant time. A recipient pins that decision to its current copy grant.
After adding a provider, refresh the list in the browser. After adding or re-sharing
a vault copy, uncheck and recheck the browser to include the new copy. A stale
snapshot cannot override a newer withdrawal from the same issuer and pairing.

### Browser storage and delivery

Direct pairing lasts for the current tab by default. **Remember this browser** is
optional on the Beta demo. It saves the restricted profile and provider keys in the
Beta origin’s IndexedDB. **Forget this browser** removes that local record. A saved
pairing never saves an approval, username, password or vault. The [preview
script](client/userscript/mesh/demo.ts) receives the approved fields through a private
`MessagePort`. It checks the empty fields and destination again and never submits the form.

The remembered private key is a non-exportable Web Crypto key. Code running on
the Beta origin may still be able to use that key. The destination page can read
filled fields. Keep this experiment isolated from real passwords.

### Direct requests only

The Beta browser sends each request to one selected App device. If no authorized
device is available, open the vault on a trusted device and try again. Backups never
serve autofill requests.

The [Firefox lab](../../e2e/connect-mesh) includes separate-origin fixtures with a
[companion](client/mesh) and a single-use ticket. Those fixtures do not describe the
same-origin Beta demo.

### Trust boundaries

Trust the browser, script manager, Beta App and approving devices. The preview shares
the App's origin and storage boundary. A URL check limits eligible entries but cannot
isolate same-origin scripts. Code running in the client can use a non-exportable key
while it is live. A device signature cannot prove which tab is active. The receiving
page can read filled values. Revocation cannot recall a delivered password.
