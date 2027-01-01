# Connect SDK

This private TypeScript workspace is shared by the KeeWebX App and fill clients. It has no vault,
extension manager, browser UI, DOM, storage or service worker dependency. Consumers supply runtime
adapters. The Mesh prototype and the released legacy transport have separate public imports.

| Import under `@keewebx/connect-sdk` | Consumer | Role |
| --- | --- | --- |
| `/legacy/contract` | App and legacy clients | Type-only wire envelopes. Existing numeric and string error codes remain readable. |
| `/legacy` | Browser extension and classic userscript | Existing encrypted protocol, transport and runtime interfaces, conversion helpers |
| `/mesh/client` | Trusted companion | `joinConnect` creates a signed pairing. Sites uses lookup. Older fixed-origin profiles support direct fill. |
| `/mesh/query` | Trusted client | Negotiate `connect.lookup.v1`, list metadata and request one selected login |
| `/mesh/discovery` | Trusted client | Refresh the signed directory, verify reachability and query ready App members on demand |
| `/mesh/query-provider` | Unlocked App adapter | Filter candidates and obtain local approval for one selection |
| `/mesh/provider` | App | `pairConnect` pairs peers, `connectRoute` derives their private route, and `serveMeshFill` or `serveMemberFill` runs one approval exchange |
| `/mesh/headless` | Opt-in node | Check the signed scope, forward one request and verify the encrypted response |

## Legacy compatibility

The existing App entry points, old browser module paths, GM keys, identity format and message
actions remain available. New client code should import the SDK and the
[autofill library](../../extensions/connect/client/autofill) directly. Changes to a package version
do not negotiate a wire version. Never retry an unauthorized or unsupported Mesh operation over
the legacy protocol.

## Single-provider lookup contract

These SDK entry points are experimental. The released App, userscript and Headless routes do
not advertise them. The single-provider adapter uses an authenticated, confidential Mesh session.
The calling client pins the provider and canonical HTTPS origin, including any non-default port,
and binds the session lifetime to the target document.

The signed `link.origin` represents the admission scope. A fixed HTTPS value only permits
that origin. A new, explicitly confirmed `browserScope` admission uses the non-URL wire value
`urn:keewebx:connect:sites:1`. It can use the directory and lookup protocols. Legacy direct
fill and delegated grants require a concrete origin. In a browser lookup the first authenticated
query pins one canonical HTTPS origin, including its effective port. Discovery, selection,
version checks and the device prompt must preserve that origin. A new site requires a new
lookup session. Signatures authenticate the requester. The trusted browser adapter must still
authenticate the tab, and the approving device must show the requested site.

```ts
import { withLookupClient } from '@keewebx/connect-sdk/mesh/query';

await withLookupClient(options, async connect => {
    const rows = await connect.query(options.origin);
    const selected = await trustedPicker(rows);
    if (selected) await connect.requestFill(selected);
});
```

1. The provider accepts a `query` only for its bound origin. Its `find` adapter must filter by
   site, unlocked vault, live authorization and browser identity before returning candidates.
   A `matches` reply contains up to 32 rows. Empty results are valid. Use opaque, scoped references
   for vault, entry and revision. Never use raw vault identifiers or password-derived values.
2. Show title, username, vault name and the locally verified device label only in trusted UI.
   Return the original selected row to the SDK. It keeps the remote token private. A new query
   or a selection invalidates the entire previous set, including on denial.
3. A `select` request triggers local approval on that provider. Only the provider can construct
   the approval object. Its `current()` checks the selected entry, revision, origin and live grant
   before and after reading. The provider replies with `denied` or one confidential `result`.
   The trusted delivery adapter rechecks the document and origin immediately before filling.
   The caller gets only `filled` or `denied`. Failures use `QueryError.code`.

### Admission, consent and withdrawal

The network owner signs a restricted browser admission. A separate decision by the original
vault owner controls each vault. Old fill-only grants keep working. An owner can renew a grant
using the same **Allow autofill requests** checkbox by turning it off and back on after reviewing
the metadata disclosure. Both the device and vault views use the same record. New grants bind the
protocol, network authority, browser key, admission, signed scope, vault and decision. Signed
per-recipient snapshots convey the scope to eligible two-way copies using their private offer IDs.

`serveAppLookup` accepts only a local admission ID and a trusted match source. It obtains the
browser link, a restricted signer and the authorized open files from Mesh. The provider uses
`serveLookup` on a distinct route. Only a signed `ready` frame in that session enables lookup.
The client waits for signed completion of each response before returning rows or filling.
The provider checks the same decision, local copy, membership and approval again at dispatch.

An offline member can serve its last verified grant until it receives a newer signed snapshot.
There is no guaranteed propagation time during a partition. Applying a withdrawal aborts the
local session. Replaying an older snapshot or granting access again cannot restore a spent
selection. A withdrawal cannot recall data already sent. Abort on navigation, lock, expiry or
dismissal. Keep metadata, tokens and credentials out of logs, persistent storage and page scripts.

The App adapter `serveKdbxLookup` searches the unlocked files in this lease. It compares
the primary URL's HTTPS origin, including the effective port. The hosted Beta demo shares
the App's origin and requires its exact test URL. Disabled, expired, recycled, deleted and
template entries are excluded. Providers use opaque references scoped to the authorized
browser, origin and query. The limit of 32 applies across all files on this provider.
After selection, the App rechecks the bound file, entry, revision and permissions during
approval and before delivery. Local tests use synthetic KDBX files and signed in-memory
sessions. The development App listens while enabled, visible and unlocked. A fill-only grant
opens no lookup listener. A lock, edit or withdrawal cancels the affected session.

## Multi-provider discovery

Create one `PairedDirectory` per pairing and one `ConnectDiscovery` per trusted picker.
Pass the last authenticated provider keys from that pairing. Use `undefined` before the first
list arrives to try the pinned network owner. A signed empty list (`[]`) removes all routes,
including that initial hint. Never accept keys, hints or a target origin from form scripts.

```ts
import { ConnectDiscovery, PairedDirectory } from '@keewebx/connect-sdk/mesh/discovery';

const providers = new PairedDirectory(channel, profile, savedKeys, () => discovery.directoryChanged());
const discovery = new ConnectDiscovery({
    ...channel, profile, providers, presence, origin, signal, current, deliver,
    onChange: snapshot => renderTrustedChoices(snapshot)
});
discovery.prepare();
void providers.refresh(signal).catch(showDirectoryWarning);
// Only after a trusted Find logins action and a live source.online:
// discovery.searchOnline();
// Close discovery on dismissal. Abort the signal on navigation.
```

- `prepare()` checks up to eight devices at once without sending an account query.
  Only a signed readiness reply on the current channel sets `source.online`. A directory
  key or a presence hint cannot authorize a search. A source with `status: 'ready'` has
  completed its query, which may have returned zero matches.
- The host refreshes the directory on pairing and restore. Concurrent reads share one
  exchange. An offline owner leaves previously verified keys usable. The change callback
  updates preflight routes. Removing a route in use invalidates the search. Devices added
  during a query wait for the next one. Headless has no lookup role.
- After a trusted click, call `searchOnline()` once to query only the live signed channels.
  If none are ready, the host can wait within the original request deadline for the first
  signed reply. A source still connecting when the query starts is `unconfirmed` and
  receives no query. Never extend the deadline or start another search automatically.
- The Beta demo prioritizes recent responders and skips silent devices using ten-second
  in-memory scheduling hints. It closes unused sessions after 25 seconds. Neither
  account labels nor results are cached. Device labels use the role and key suffix.
- For an explicit combined directory scan and query, `await discovery.refresh()` retires
  old choices and starts a new round. It is unsuitable for pre-click readiness checks.
  Up to four probes negotiate at once. The default per-peer timeout is eight seconds
  with direct connections or 20 seconds with TURN enabled. The scan budget is at most
  30 seconds. The default round lifetime is 60 seconds.
- `snapshot.sources` exposes per-device progress. Use `snapshot.accounts` for grouped choices.
  Each refresh shares a fresh query ID across the independent signed sessions. The Mesh host
  derives opaque references from the vault issuer, vault ID, signed grant decision, browser
  audience, query ID, entry UUID and encrypted snapshot digest. It never reads password
  fields for grouping. Raw database IDs and the snapshot digest stay on the provider.
- Only identical vault, entry and version references with consistent titles and usernames
  share a group. Missing snapshot evidence produces a random version reference. Independent
  saves can appear separately even when the entry is unchanged. Each source keeps its own
  vault name.

### Version review

Render only `snapshot.accounts` as choices. Raw device replies in `snapshot.sources`
may include obsolete matches. Use the account's `status` to decide how to present it.
Replace the view on every `onChange`. Keep partial results read-only. If the user
chooses **Review available logins**, call `discovery.reviewAvailable(snapshot)` to stop
waiting. Show the new view and wait for a user selection. A missing directory or
an unresponsive device alone does not require a separate review.

| Status | Picker behavior |
| --- | --- |
| `checking` | Show progress. Selection is blocked while a later result could supersede this row. |
| `current` | The observed replies offer an unambiguous copy. Let the user request it from a live source. |
| `conflict` | Show “These copies changed independently. Choose the version to use.” A concurrent removal can leave only one visible branch. |
| `unknown` | Explain once that KeeWebX cannot order the copies. Require the user to choose a specific copy. |

Use `discovery.requestAccount(account)` for a current account or pass an original row as
the second argument to choose a different source. The SDK ranks only live, eligible copies
of that version. A verified direct connection precedes a relay, then an unknown path.
The host's path hint applies only when the session does not report one. Ties use the
authenticated device key. Only a current version has a `recommended` row. It never sends
a request by itself. For other versions the user must choose the exact account and source.

The lower-level `discovery.requestFill(row)` also accepts a current row. For a conflict or unknown ordering,
pass `discovery.requestFill(row, reviewedAccount)` only after the user selects that version.
Both objects must come from the live view. A changed view invalidates prior reviews.
The SDK rejects superseded and copied rows. Selection still requires the original provider's
approval. Other sessions close on selection and a denial never reroutes.

Discovery opts into version evidence with `versioned: true` on its signed query. Plain
single-provider queries keep their original shape. A provider that rejects the extension
stays unavailable. There is no automatic retry with weaker checks. The App sends opaque
markers for up to 32 authorized vaults and up to 32 ancestors per vault, scoped to this
query. A missing or partial graph cannot establish a fork by omission. Verified parent
edges determine precedence. Wall clocks, arrival order and device preference do not.

Each witness covers the whole site search for its vault, even when empty. A proven
descendant supersedes the previous search after a deletion, recycle-bin move, expiry or
URL change. This avoids sending deleted IDs or matching records from other sites. The
picker keeps opaque evidence of withdrawn versions until this round ends. A refresh starts
with fresh identifiers. Offline devices can hold unseen edits. A recommendation applies
only to the replies observed in this search. Lookup never changes a KDBX or performs a merge.

## Mesh prototype

### Pairing and authorization

Supply a confidential, ordered Mesh transport and a network configuration on each side.
The browser calls `joinConnect` with `browserScope` for Sites or an exact HTTPS origin for a
single-site client. Each pairing gets a fresh,
non-exportable signing key. Require explicit comparison and consent on both devices within
two minutes. Either device can show the QR code.

- Direct mode uses Mesh’s temporary `kwx4` QR. To display one on the browser, pass
  `showRequest` and `temporary: true`. To scan or paste the owner’s code, pass `invitation`.
  The QR alone gives no authority. The signed handshake binds the roles, owner key, network,
  scope and code. Show the owner’s name and key suffix from the third argument to `confirm`.
- The network owner checks the Connect role and allowed scope in `pairTemporary`. Derive
  the scoped link with `temporaryConnectLink` only after approval. A dedicated Connect-only
  provider can instead call `pairConnect` with `intent: { networkId, temporary: true, name }`,
  adding `browserRequest` to scan the browser’s QR. That adapter rejects member enrollment.
- The delegated lab and older clients keep their typed `kwx/connect-pair/1` and
  `kwx/connect-request/1` envelopes. Omit `temporary` when generating one of these codes.
  `isConnectOwnerInvitation(text, false)` limits the delegated scanner to legacy invitations.
  `isConnectBrowserRequest` recognizes only legacy browser requests.

For direct camera input, `isConnectOwnerInvitation(text)` accepts a temporary code or a legacy
owner envelope. Require the signed review even after this local format check. Never fall back
to a different protocol after a refusal. Keep temporary rendezvous information private.

The [Mesh membership layer](../mesh/src/connect.ts) restricts a Connect browser
to the `fill` permission. The App saves the browser registration separately
from each vault owner's allowlist. An authorized, unlocked device must still
approve every fill. Locking ends the active fill session. Remove the browser
or withdraw its vault permission to revoke access. If pairing is interrupted
after both approvals, check the owner’s device list before retrying because
the final receipt may have been lost.

The older in-memory direct adapter binds a grant to one unlocked vault. It
rolls back provisional grants on failed exchange. Invalidate these grants on
lock, profile change or provider shutdown. That adapter requires re-pairing.

Keep the resulting `ConnectProfile` on the trusted companion origin. It contains key handles and
a sensitive link secret. Do not expose it to form pages, userscript storage or discovery services.
`openConnectClient` checks the requested origin and the client's public key. `connectRoute` derives
a dedicated route from the link secret, network, both keys, admission ID and origin. Repeated fills
use the same grant with a new signed session each time. No device roster, sync, vault or backup
access follows from the pairing.

### Direct approval

The `connect.fill.v2` session binds the pinned client and provider keys to their respective roles.
The provider enforces the site grant even if a client skips its local checks. A valid signature
authenticates the peer key but cannot attest to the active browser tab.

1. The trusted client requests one canonical HTTPS origin, including any non-default port.
2. The App checks the peer and origin, selects an unambiguous entry and asks for explicit approval.
   Its [approval adapter](../../extensions/connect/app/mesh/approval.ts) pins the account, revision
   and authorization epoch. The read is single-use. An unauthorized site, ambiguous match or
   rejected prompt returns the same denial (`null`) to the client.
3. The provider rechecks the grant before reading and at dispatch. Only the username and password
   are eligible. Once data has been sent, revocation cannot withdraw it from a receiving peer.
4. The recipient acknowledges the response. After another policy check the provider signs
   completion. The cooperative client releases the pending result only after this confirmation,
   then closes the session. A signed receipt confirms receipt by the client, never a DOM write.
5. The caller must still verify the original document and form at each write. The receiving page
   can observe both fields. JavaScript cannot guarantee erasure of all copies of a string.

Pass an `AbortSignal` for lock, revocation or navigation. A generation check must stay false for
an invalidated session, including after unlock. Invalid operations, timeouts and interrupted
sessions reject the request. A failed session needs a fresh user action. There is no implicit
discovery retry, background polling or permission inheritance from sync.

### Live Member approval

This opt-in path uses a separate, single-use grant. The trusted hosts must supply their
existing pairings, an independently selected vault and local authorization checks.

1. During enrollment, the companion calls `receiveClientGrant`. The designated Member calls
   `receiveMemberGrant` with locally pinned network, roster, vault, node, origin and client policy.
   The owner calls `ConnectVaultOwner.delegate` after confirming the selection. It sends a signed
   scope to Headless over the owner control channel, then to the Member and finally the client
   through their own authenticated Mesh pairings. Each receiver verifies the scope. No pairing
   secret is shared between the three recipients. Finish setup before disconnecting the owner.
2. The trusted companion provisions `{ mode: 'member', network, profile, grant }` internally.
   `requestMemberFill` checks the paired origin and signs a request with a disposable response
   public key. The maximum request lifetime is 60 seconds, bounded by the grant expiry. The
   browser handoff can expire sooner. No direct or legacy fallback follows a denial.
3. With `connectQuery` enabled, Headless checks the pinned owner, signed roster, node and Member
   introductions. It accepts only a single authenticated request for a pending grant. The
   designated browser listens with `serveUnlockedMember`. Its host must pin the Vault Owner
   independently, provide a current verified membership with both `read` and `forward`, verify
   local consent and recheck persistent permissions. Abort on lock, role or profile change.
4. After the live decision the Member checks the node again over the signed session and
   rechecks the pinned entry before reading a password. The Member signs and seals a padded
   login or denial for this request. Headless and the client check the signature, length,
   expiry and exact fields. Only the requesting companion holds the disposable private key.
   Headless sees routing keys, timing, an opaque vault ID, a salted site digest and padded
   response lengths. A guessed origin can be checked against the digest.
5. A grant expires in at most 15 minutes. Approval, denial or an interrupted accepted request
   consumes it. The owner can leave after setup. Use `revokeDelegated` for a live registration,
   or `withdrawDelegation` after reconnect with the original pairing and grant. Await a node
   receipt before reporting withdrawal. A disconnected device cannot act on an unseen
   revocation. No new fill can recover a previous login from Headless.

The Member also rejects reused grants in its current JS instance. This extra replay guard
does not span reloads or tabs. Headless keeps its pending and consumed IDs in memory, drops
all pending work on roster changes or restart and requires a new signed control exchange.
An owner must authorize the next attempt. Existing backups never count as fill consent.

Run `bun run --filter @keewebx/connect-sdk test` from the repository root. See the
[local synthetic browser exercise](../../e2e/connect-mesh) for an isolated example.
