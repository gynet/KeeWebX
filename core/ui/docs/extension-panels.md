# Bundled extension panels

The installed list, settings shortcuts and panel detail view read one registry.
A panel ships with the app. The [public SDK](../../extension-sdk/README.md)
continues to produce data-only theme packs.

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
