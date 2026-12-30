# Connect SDK

This private TypeScript workspace is shared by the KeeWebX App and fill clients. It has no vault,
extension manager, browser UI, DOM, storage or service worker dependency. Consumers supply runtime
adapters. The Mesh prototype and the released legacy transport have separate public imports.

| Import under `@keewebx/connect-sdk` | Consumer | Role |
| --- | --- | --- |
| `/legacy/contract` | App and legacy clients | Type-only wire envelopes. Existing numeric and string error codes remain readable. |
| `/legacy` | Browser extension and classic userscript | Existing encrypted protocol, transport and runtime interfaces, conversion helpers |
| `/mesh/client` | Trusted companion | `joinConnect` creates a site-specific profile, `openConnectClient` checks it, and `requestMeshFill` requests one fill |
| `/mesh/provider` | App | `pairConnect` pairs peers, `connectRoute` derives their private route, and `serveMeshFill` runs one approval exchange |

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
identity and calls `pairConnect` with the active network ID. The companion calls `joinConnect`
with the invitation and generates a fresh, non-exportable signing key. Both hosts independently
supply the same canonical HTTPS origin. The signed pairing scope binds `kwx/connect-pair/1`,
the network ID, a random admission ID and the origin. The invitation omits the site and pair
secret. Compare the codes and require explicit consent on both sides within two minutes.

Pairing establishes a private link. The [Mesh membership layer](../mesh/src/connect.ts) separately
checks the owner and signs a session-specific `connect` membership with only the `fill` permission.
The issuer prepares the grant before sending its saved receipt and rolls it back if the exchange
fails. The owner keeps the grant in memory and binds it to one selected unlocked vault. A signed
record or a saved client profile cannot restore a revoked grant. The host must invalidate grants
on lock, profile change or provider shutdown. Pair again to obtain a new grant.

Keep the resulting `ConnectProfile` on the trusted companion origin. It contains key handles and
a sensitive link secret. Do not expose it to form pages, userscript storage or discovery services.
`openConnectClient` checks the requested origin and the client's public key. `connectRoute` derives
a dedicated route from the link secret, network, both keys, admission ID and origin. Repeated fills
use the same grant with a new signed session each time. No device roster, sync, vault or backup
access follows from the pairing.

### One fill per session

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

Run `bun run --filter @keewebx/connect-sdk test` from the repository root. See the
[local synthetic browser exercise](../../e2e/connect-mesh) for an isolated example.
