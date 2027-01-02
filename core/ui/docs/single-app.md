# One main KeeWebX App

The first top-level browser page acquires an exclusive Web Lock before starting
the vault. Further pages show **KeeWebX is already open** with **Close this tab**
as the main action and **Try switching to KeeWebX** as an alternative. They do not create another vault model or show another
unlock form. Opening another database within the main App continues to work.

A fresh duplicate with an opener and no navigation history attempts to close
itself once. Other duplicates only attempt closure when the user selects the
close action. If the browser refuses, the page explains how to close it through
the tab overview. Closure is restricted to a secondary page that has never
started a vault; a page promoted to primary cannot be closed by a queued attempt.
The original App, its unlock state and Connect protocol are not changed.

The optional switch action asks the existing connection worker to query the browser's
actual lock holder and focus that WindowClient. It creates no new window and
stores no owner ID. When focus is unsupported, refused or slow, the page gives
a manual tab-switching instruction. A late query cannot focus a tab after its
fallback deadline.

Browsers use different identifiers for Web Locks contexts and Service Worker
WindowClients. The primary asks the worker for its own browser-observed client
ID, then holds an auxiliary locator lock for the same lifetime as the main lock.
The worker resolves that locator only when both locks belong to the same browser
context. This adds no persistent registry and survives a worker restart without
requiring the background App to answer a probe.

## Ownership and recovery

- Hiding or suspending the main page does not transfer ownership. There are no
  heartbeats or expiry-based takeovers.
- A visible waiting page queues an exclusive request. When the main document
  closes and releases its lock, only one waiter can start the vault.
- Hidden waiting pages cancel their queue entries and rejoin when visible. This
  prevents unused background duplicates from taking over during a main-tab reload.
- A back-forward cached primary retains its lifetime lock. A cached waiting page
  cancels its queued work and checks ownership again when restored.
- Lock-service errors show a retry action and do not start an uncoordinated vault.
  Startup errors retain the existing vault error screen.
- Connect authorization and database permissions retain their existing checks.
  App ownership grants no account access or unlocked database state to a new page.

Pages that share the same browser storage partition, origin and storage
namespace share one lock. This includes copies hosted in different directories
because they read and write the same list of vaults and file links. To run two
independent copies at once, use separate origins or build them with different
`KEEWEBX_STORAGE_NAMESPACE` values. The optional switch action can only focus
a tab from the same deployment directory.

## Platform and upgrade boundaries

On official sites and [self-hosted HTTPS deployments](../../../docs/self-host.md#updating-a-deployment),
the visible primary page checks the service worker in its own deployment
directory before constructing the vault model or showing the unlock form.
An installed update can activate and reload the page at this point, even
offline. A controlled page checks the network when online.
The first visit can continue during the initial offline precache. A 2.5-second
budget bounds the startup check. A late response cannot reload a running app.

The worker checks JS and CSS against the build's integrity hashes before
accepting an update. A stale bundle served with HTTP 200 or an incomplete
download leaves the existing offline shell usable.

On official sites, the visible, online app also checks hourly and on return to
the foreground after 15 minutes. A transition through offline permits a fresh
check when the connection returns.

A downloaded update waits for the next safe startup. A suspended PWA returning
to an untouched welcome screen can apply an already installed update. Entering
credentials, opening a file picker, editing a vault, visiting Mesh and recovery
are excluded. **Reload to update** remains available on the idle welcome screen
even when the controller changed after the startup timeout. Leaving the welcome
screen or starting a new interaction cancels a pending reload. A secondary tab
checks for a changed controller before taking over as primary.

The administrator controls the release served at each self-hosted address.
Plain HTTP and local HTML retain manual upgrades. Local HTML never registers
a service worker.

This feature coordinates top-level HTTP(S) pages in a browser that supports Web
Locks. Downloaded file pages, extension documents and embedded frames retain
their existing startup behavior. Different browsers, private profiles and
storage partitions do not share locks. Safari tabs and installed PWAs may
occupy separate partitions.

Already open pages must load this version to participate. Save pending database
edits and refresh the original App after updating; an older document cannot be
retroactively assigned a browser lock by code it has not loaded.

Desktop browser acceptance is distinct from native iOS confirmation.
