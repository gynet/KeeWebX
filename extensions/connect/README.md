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

The [provider](app/mesh) and [trusted companion](client/mesh) only run in the
[local test harness](../../e2e/connect-mesh). Its [restricted userscript](client/userscript/mesh)
can access the login form and an expiring handoff ticket. It cannot load signing keys or request
a database. This experiment is excluded from the regular installers and Web App startup.
