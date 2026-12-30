# KeeWebX architecture

The browser app and the headless tool share TypeScript libraries. Only the browser app opens a vault. A peer that stores ciphertext can verify a signed revision without decrypting its entries.

## Core application

| Directory | Responsibility |
| --- | --- |
| [core/db](core/db) | KDBX reader, writer, key derivation, encryption and decryption |
| [core/vault](core/vault/src) | Vault sessions, [merge decisions](core/vault/src/comp/app/vault-merge.ts), [storage interface](core/vault/src/storage), [events](core/vault/src/framework/events.ts) and [extension registration](core/vault/src/extension-host) |
| [core/ui](core/ui/src) | Browser app, unlock and editing flows, [extension host](core/ui/src/extension-host) and application build |
| [core/ui-kit](core/ui-kit) | Components and styles shared by the app and browser client |
| [core/extension-contract](core/extension-contract) | Signed catalog verification, manifest validation, version compatibility, theme and language schemas |
| [core/extension-sdk](core/extension-sdk/README.md) | Theme authoring, pack validation and offline catalog signing |

## Shared libraries

| Workspace | Responsibility |
| --- | --- |
| [connect](shared/connect) | Connect wire contracts, legacy client SDK and separate experimental Mesh fill endpoints |
| [crypto](shared/crypto/src) | Device identities, signatures and hashes |
| [p2p](shared/p2p/src) | Discovery, pairing, transport interfaces, authenticated sessions and the browser WebRTC adapter |
| [mesh](shared/mesh/src) | Device membership, ownership transfer, per-vault permissions and revocation |
| [sync](shared/sync/src) | Revision history, encrypted snapshot exchange, verification, receipts and queued transfers |
| [backup](shared/backup/src) | Snapshot creation, integrity checks, ordering and storage limits |

Libraries work through explicit inputs and adapters. The shared sync engine handles encrypted bytes. When changes diverge, the unlocked vault decides whether to merge them or ask for review.

## Official extensions

The app owns navigation, vault access, save decisions and permissions. Each built-in extension ships with the app and exports its public entry points in its package manifest. The host binds them to [typed interfaces](core/ui/docs/extension-panels.md). A page consumes those bindings. Provider-specific forms, errors, workers and subscriptions live with the provider.

- [Linked Local File](extensions/linked-local-file) owns file selection, access checks and writes to a linked file.
- [WebDAV](extensions/webdav) owns remote file requests and connection screens. [Browser authentication](extensions/webdav/browser-auth) holds the optional sign-in policy.
- [Connect](extensions/connect) separates the [App controls](extensions/connect/app), the [app server](extensions/connect/server), the [handoff page and worker](extensions/connect/bridge), the [browser extension and userscript](extensions/connect/client), [shared autofill](extensions/connect/client/autofill) and [diagnostic event definitions](extensions/connect/diagnostics).
- [Languages](extensions/languages) supplies reviewed text catalogs and the language selector. The app resolves the locale and stores the preference.
- [Themes](extensions/themes) owns the Light and Dark palettes, system mode and workspace theme selection. Additional official palettes ship as signed data packs.
- [KeeWebX Mesh](extensions/keewebx-mesh) manages devices, network settings, per-vault sync, conflict review and browser persistence. [Backup history](extensions/keewebx-mesh/backup) has its own entry point so the host can enable it independently.

The built-in Mesh extension uses `@keewebx/mesh-extension`. The shared catalog library uses `@keewebx/mesh`.
Mesh (Beta) registers as `core.mesh`. The former `core.device-sync` ID is reserved for
deprecated Device Sync. Existing links remain manageable in the Devices tab. They do
not become Mesh members automatically. The `deviceSync.*` preferences and `device-sync`
IndexedDB key prefixes identify stored data independently of the extension route.
Builds can exclude the provider with `KEEWEBX_DEVICE_SYNC=0`.

The [sync host](core/ui/src/extension-host/vault-sync.ts) binds one trusted, bundled
[sync contribution](core/ui/src/extension-host/sync-contribution.ts) before the first render.
It checks API version 1, the registered ID and all required callbacks. The app root calls
`useLifecycle` while views observe `useEnabled` and render the supplied status, notice,
conflict and pause components. Opening settings loads the panel on demand. The extension
owns peer sessions and retries independently of that panel. This internal API accepts
app and file models.

Mesh and Headless use the same [peer session](shared/sync/src/peer-session.ts).
An offline peer stays in discovery. Once a peer responds, negotiation has a deadline.
After both sides exchange listings, the browser probes the data channel every 25 seconds
and Headless every 15 seconds. Each probe allows 12 seconds for a reply. A foreground
browser owns these channels while Mesh is enabled and the profile is accessible.
Resuming a suspended page checks or reopens them. A successful probe establishes
device presence only. Vault sync and backup confirmation each require their own evidence.

### Optional language and theme packs

The [official pack registry](core/ui/src/extension-host/official-registry.ts) downloads
a signed catalog and packages from the app’s origin. The [pack contract](core/extension-contract/src/official.ts)
checks the catalog against keys pinned in the build, then verifies the package digest,
manifest and host compatibility. The official catalog and community theme directory
use separate signing keys and signature contexts. An official pack supplies either
translations or a pair of light and dark palettes. It has no executable code or permissions.

The registry stores verified releases and their signed catalogs in IndexedDB for
offline use. It tracks catalog sequence numbers and withdrawn digests across updates.
The host can update a pack independently of the app and keep one previous version
for rollback. See the [SDK publishing guide](core/extension-sdk/README.md#publish-official-language-and-theme-packs).

## Companion applications

[KeeWebX Headless](companions/headless) stores encrypted revisions in SQLite.
Run `start` to add a node or reconnect an existing profile. The
[upgrade guide](companions/headless/README.md#move-a-local-backup-into-mesh)
explains how to move a standalone backup into Mesh.

The Mesh owner manages the member list. The original vault owner authorizes
each [snapshot](shared/sync/src/offline.ts) for a specific browser, node and
member list. After a restart, Headless uses saved browser connections to
request the signed list from the owner or a known member. It checks the
list against its saved version and membership before offering stored
snapshots. The receiving browser keeps the original owner as the
sync peer and uses the same unlock flow as a direct transfer.

## Development

Use Bun 1.3.11 for the full suite, matching the [Headless CI runtime](.github/actions/storage-tools/action.yml),
and Node.js 22.15 or later. Run commands from the repository root.

Preview local checks with `bun run test:changed --plan` or run them with
`bun run test:changed`. The default comparison uses the merge base with
`origin/master`, including local edits. Supply another base as the final argument
when needed. Changes to shared code, unknown paths or a missing base select
the full unit suite. Browser jobs use a separate selection from the same plan.

```sh
bun install --frozen-lockfile
bun run check:boundaries
bun run test
bun run build
```

Keep unit tests in the workspace that owns the behavior. Cross-workspace browser tests live in [e2e](e2e). The [dependency checks](scripts/check-boundaries.ts) enforce ownership and restrict access to privileged entry points.
