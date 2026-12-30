# Connect SDK

This private TypeScript workspace is shared by the KeeWebX App and fill clients. It has no vault,
extension manager, browser UI, DOM, storage or service worker dependency. Consumers supply runtime
adapters. The Mesh prototype and the released legacy transport have separate public imports.

| Import under `@keewebx/connect-sdk` | Consumer | Role |
| --- | --- | --- |
| `/legacy/contract` | App and legacy clients | Type-only wire envelopes. Existing numeric and string error codes remain readable. |
| `/legacy` | Browser extension and classic userscript | Existing encrypted protocol, transport and runtime interfaces, conversion helpers |
| `/mesh/client` | Trusted companion | `requestMeshFill` asks a pinned provider for one approved fill |
| `/mesh/provider` | App | `serveMeshFill` runs the approval policy and sends a single response |

## Legacy compatibility

The existing App entry points, old browser module paths, GM keys, identity format and message
actions remain available. New client code should import the SDK and the
[autofill library](../../extensions/connect/client/autofill) directly. Changes to a package version
do not negotiate a wire version. Never retry an unauthorized or unsupported Mesh operation over
the legacy protocol.

## Mesh prototype

Use a dedicated pair of Connect identities with an independently authorized peer key, confidential
ordered transport and a fresh route. Enrollment and pin storage belong to the host. Reusing the
Mesh transport grants no roster, vault, sync or backup operations. The protocol binds the two
pinned roles to the signed session transcript under `connect.fill.v2`.

1. The trusted client requests one canonical HTTPS origin, including any non-default port.
2. The App checks the peer and origin, selects an unambiguous entry and asks for explicit approval.
   Its [approval adapter](../../extensions/connect/app/mesh/approval.ts) pins the account, revision
   and authorization epoch. The read is single-use. An inaccessible origin or rejection returns
   the same denial to the client.
3. The provider rechecks the grant before reading and at dispatch. Only the username and password
   are eligible. Once data has been sent, revocation cannot withdraw it from a receiving peer.
4. The recipient acknowledges the response. After another policy check the provider signs
   completion. The cooperative client releases the pending result only after this confirmation,
   then closes the session. A signed receipt confirms receipt by the client, never a DOM write.
5. The caller must still verify the original document and form at each write. The receiving page
   can observe both fields. JavaScript cannot guarantee erasure of all copies of a string.

Pass an AbortSignal for lock, revocation or navigation. A generation check must stay false for
an invalidated session, including after unlock. A failed session needs a fresh user action.
There is no implicit discovery retry, background polling or permission inheritance from sync.

Run `bun run --filter @keewebx/connect-sdk test` from the repository root. See the
[local synthetic browser exercise](../../e2e/connect-mesh) for an isolated example.
