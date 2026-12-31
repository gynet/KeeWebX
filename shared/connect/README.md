# Connect SDK

This private TypeScript workspace is shared by the KeeWebX App and fill clients. It has no vault,
extension manager, browser UI, DOM, storage or service worker dependency. Consumers supply runtime
adapters. The Mesh prototype and the released legacy transport have separate public imports.

| Import under `@keewebx/connect-sdk` | Consumer | Role |
| --- | --- | --- |
| `/legacy/contract` | App and legacy clients | Type-only wire envelopes. Existing numeric and string error codes remain readable. |
| `/legacy` | Browser extension and classic userscript | Existing encrypted protocol, transport and runtime interfaces, conversion helpers |
| `/mesh/client` | Trusted companion | `joinConnect` creates a site-specific profile, `openConnectClient` checks it, and `requestMeshFill` or `requestMemberFill` requests one fill |
| `/mesh/provider` | App | `pairConnect` pairs peers, `connectRoute` derives their private route, and `serveMeshFill` or `serveMemberFill` runs one approval exchange |
| `/mesh/headless` | Opt-in node | Check the signed scope, forward one request and verify the encrypted response |

## Legacy compatibility

The existing App entry points, old browser module paths, GM keys, identity format and message
actions remain available. New client code should import the SDK and the
[autofill library](../../extensions/connect/client/autofill) directly. Changes to a package version
do not negotiate a wire version. Never retry an unauthorized or unsupported Mesh operation over
the legacy protocol.

## Mesh prototype

### Pairing and authorization

Supply a confidential, ordered Mesh transport and a network configuration on each side. The
[owner adapter](../../extensions/connect/app/mesh/owner.ts) uses the joined Network Owner's
identity and calls `pairConnect` with the active network ID. The browser calls `joinConnect`
and generates a fresh, non-exportable signing key. Both hosts independently supply the same
canonical HTTPS origin. Compare the site and codes and require explicit consent on both sides
within two minutes. Either device can show the temporary code.

- When the owner displays an invitation, the browser accepts it through `invitation`.
  The signed scope binds `kwx/connect-pair/1`, the network ID, a random admission ID and the
  origin. This format also supports manual entry.
- When the browser displays a request through `showRequest`, the owner scans it and supplies
  `browserRequest`. The signed scope binds `kwx/connect-request/1`, the deadline and the origin.
  After comparison the owner sends its network ID in the signed join. Both sides derive the
  admission ID from the fresh pairing secret, network ID and origin.

Use `isConnectOwnerInvitation` on the browser and `isConnectBrowserRequest` on the owner
to filter camera input locally. Both formats exclude the site, long-lived link secret, vault
contents and credentials. Keep the temporary rendezvous information private.

Pairing establishes a private link. The [Mesh membership layer](../mesh/src/connect.ts) separately
checks the owner and signs a session-specific `connect` membership with only the `fill` permission.
The owner prepares the grant before sending its saved receipt and rolls it back if the exchange
fails. The owner keeps the direct grant in memory and binds it to one selected unlocked vault. A signed
record or a saved client profile cannot restore a revoked grant. The host must invalidate direct grants
on lock, profile change or provider shutdown. Pair again to obtain a new grant.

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
