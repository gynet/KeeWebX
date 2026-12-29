# Bundled extension panels

The installed list, settings shortcuts and panel detail view read one registry.
A panel ships with the app. The [public SDK](../../extension-sdk/README.md)
supports theme authoring and validation of bundled language packs.

## What the host provides

| Entry point | Responsibilities |
| --- | --- |
| [PanelContribution](../src/extension-host/panel-contribution.ts) | A stable ID, display metadata, a settings component and an optional shortcut. The app owns focus, Back and navigation. |
| [RemoteStorage and LinkedStorage](../src/extension-host/storage-contribution.ts) | Providers supply connection forms, file access checks, error presentation and write-back. The app combines a remote connection with the vault credentials only when it calls the vault API. |
| [SyncContribution](../src/extension-host/sync-contribution.ts) | The app starts a single runtime. The Mesh extension supplies per-vault status, conflicts, sharing and device discovery. Before unlock, the host checks only whether a stored sync record exists. |
| [Language catalog](../src/extension-host/bundled-languages.ts) | The host binds reviewed [language packs](../../../extensions/languages) before the first render. Appearance and the Languages panel use the same preference. |
| [Workspace runtime](../src/extension-host/workspace-runtime.tsx) | The app mounts Connect prompts and theme subscriptions once. Connect manages its sessions. The app can cancel pending prompts at lock. |
| [LibraryHost and LibraryViews](../src/extension-host/library-contribution.ts) | The host places controls, lists and details and ignores stale previews. The theme extension handles parsing, signature checks, previews and removal. |

These are internal interfaces for code reviewed and shipped with the app.
Some trusted components still receive the application or file model. The
interfaces organize code and do not isolate untrusted JavaScript. A community
theme is validated data. It cannot request a vault, a background task or
network access. Local import requires a build with `KEEWEBX_THEME_PACK_IMPORT=1`.

## Execution and updates

Showing a panel and running work have separate lifetimes. The app calls
`useWorkspaceRuntime` once at the root. Its `WorkspaceRuntime` exposes the
Connect controls, prompts and unlock requests plus the active theme style.
Connect stops the server and cancels pending requests on disable or unmount.
Themes removes its storage and media listeners on unmount. Mesh uses
`SyncContribution.useLifecycle` so it can sync while the panel is closed.

An [invitation worker](../../../extensions/keewebx-mesh/invitation-worker.ts)
encodes one QR image off the main thread. A browser may suspend the whole page. Use
[Headless](../../../companions/headless/README.md) for a node that runs independently.
The [service worker](single-app.md#platform-and-upgrade-boundaries) caches
the app and stages updates. It never runs Mesh in the background.

The app and all built-in extensions ship together. Keep each feature's saved
settings across upgrades, including a disabled switch. A package version in
the list is informational. The separately installed Connect browser client,
userscript and Headless process each have their own release.

Opening **Extensions → Browse** is a user action. Directory lookup, file
preview and installation require explicit steps. An app upgrade must never
silently replace an imported theme. The public SDK has no automatic updater.

Run `bun run check:boundaries` after changing a binding. A screen must not
import provider UI directly. Add a typed capability to the host and test the
provider against it. Keep access checks in the vault and storage layers too.

## Add a panel

1. Declare a stable `core.*` ID, name, kind and `packageVersion` in the extension.
   Read the version from the package manifest. Share the same metadata with
   any storage adapter so its ID stays consistent across the two hosts.
2. Export a [PanelContribution](../src/extension-host/panel-contribution.ts)
   from the package's UI entry point. Use a type-only import for the interface.
   [WebDAV](../../../extensions/webdav/index.ts) is a small example.
3. Bind the contribution once in [bundled-panels.ts](../src/extension-host/bundled-panels.ts).
   The binding selects the props for each render. Use `workspace` for a panel
   that needs only the current model. Declare a new host capability explicitly
   when a panel needs another service.
4. Add a test for the panel's behavior. Panel infrastructure tests live in
   [panel-contribution.test.ts](../tests/panel-contribution.test.ts).
   Run `bun run test:core`, `bun run check:boundaries` and the settings navigation
   tests after changing shared behavior.

## Lifecycle and versions

- The host validates the panel API version, semantic package version, ID,
  display metadata and hooks during registration. Registry order is display
  order. A duplicate ID fails registration.
- `describe(model)` runs while rendering the list. Use it for localized text
  derived from current state. Keep it free of requests and subscriptions.
- Set `listingTitle` when the directory and detail heading need a more
  descriptive title. The host translates it and falls back to the short
  extension name used by the toolbar and accessibility labels.
- Set `presentation` to `page` for a standalone workspace. Directory entries
  and shortcuts open the same registered panel by ID. Back returns to the
  originating launcher. The default `inline` opens an extension detail card.
- `getSettings()` resolves the component on first use. The binding caches
  the component type. Each render receives current props. Keep component
  state and subscriptions inside the mounted component.
- `shortcut` optionally places a button in a supported settings section.
  The button and list row open the same ID. A new section requires a host
  layout decision.
- The package version identifies the extension release. The detail view
  separately shows the KeeWebX build. Panel API version 1 describes the
  internal UI contract. Peer versions and sync protocols have separate
  lifecycles.

## Build variants

The registry uses explicit package imports for the standalone build. Keep
the Mesh package behind the conditional entry in
[vault-sync.ts](../src/extension-host/vault-sync.ts). With
`KEEWEBX_DEVICE_SYNC=0` the host omits its entry and keeps all other panels.
Runtime storage registrations continue to use
[storage-extensions.tsx](../src/storage-extensions.tsx) for their own
registration and removal lifecycle.
