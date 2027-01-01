# Testing KeeWebX Mesh

From the repository root, install dependencies and build the database once.
Rebuild it after changing the database package.

```sh
bun install --frozen-lockfile
bun run --filter @keewebx/db build
bun run test:mesh
```

Pass one or more module names to focus a change. The runner isolates each
file in its own Bun process, prints one result per module and shows the full
output of failures. Counts refer to test files.

```sh
bun run test:mesh versions conflicts
bun run test:mesh headless
bun test extensions/keewebx-mesh/tests/headless-sync.test.ts
```

| Module | What to check |
| --- | --- |
| `pairing` | Invitations, confirmation order, interruption and cancellation |
| `members` | Member selection, enrollment, removal, signed editor lists and catalog state |
| `versions` | Revision graph, branch selection, missing parents and resumable transfers |
| `conflicts` | Field and line merges, replay of reviewed notes, saving and reopening a merged file |
| `sync` | Exchange, receipts, live updates and runtime scheduling |
| `headless` | Multi-editor KDBX scenarios, the SQLite receiver, continuous local copies, concurrent writers and backup recovery |

## Browser pairing (Beta)

Choose **Create network** once. On an existing device, open **Devices → Add
device**. On a new phone, tablet or computer, choose **Join existing network**.
Either browser can display the QR. For Headless, scan the terminal's code on
the network owner’s device. There is no device type selector.

A `kwx4` QR contains a temporary invitation, its expiry and an issuer tag.
Keep it private. The peers exchange signed declarations on a temporary channel.
The comparison code binds the session, both declarations and the resulting
permissions. Check the requested access and the full code on both screens,
then confirm on each device. A device name is only a label.

| Participants | Effect after both confirmations |
| --- | --- |
| Network owner and new app | A Mesh member can sync vaults that are shared separately. |
| Existing member and new app | A pending request goes to the network owner for approval within 24 hours. |
| Network owner and Headless | A backup node can store authorized encrypted copies. |
| Network owner and Connect | A restricted browser can request fills for the approved HTTPS origin. It needs a separate vault grant and approval for each fill. |

Other combinations are refused. A disabled Connect provider cannot admit a
browser as a regular member. Both endpoints check the approved exchange before
saving. If the last receipt is interrupted after approval, check both device
lists before retrying. A local record may already exist.

The app still reads supported older invitations with their original checks.
Older readers may need an update to read the new QR. A refused `kwx4` request
never retries with a different role or an older protocol.

The local `next-keewebx-mesh.spec.ts` browser tests exercise both directions
through loopback discovery, QR images, camera simulation and invitation files.

## Sync between members (Beta)

After two members have been introduced and both have accepted the shared
vault, they can sync with each other while the network owner, vault owner
and Headless are offline. Both browsers need a compatible Mesh version,
the same signed editor list and an unlocked copy with sync enabled. They
need to be reachable at the same time for a direct exchange.

- The network owner approves devices. The vault owner signs the list of
  editors for each vault. Membership alone gives no access to a vault.
- An editor can forward a signed decision and exchange changes. This grants
  no permission to add editors, offer the vault to new devices or distribute
  the optional version history. A member receipt confirms only that member's
  copy. Headless issues its own backup receipt.
- Revocation takes effect when a device receives the newer decision.
  Two isolated devices can keep using their last known permissions until
  they reconnect to an up-to-date participant. Stopping sharing preserves
  local files and pending conflict copies.

Catch-up transfers the latest encrypted KDBX, including the entry history it
still contains. With a common saved version, independent changes to different
entries or fields merge automatically. A permanent deletion carries a UUID
and deletion time so an unchanged stale copy cannot restore it. Editing a
deleted entry concurrently, competing edits to the same value, or missing
evidence of a shared base can require review. Both copies remain available.

### Implementation and focused tests

| Layer | Responsibility |
| --- | --- |
| [Signed decisions](editor-policy.ts) | Validate the schema, verify the vault owner's signature and order versions within one network and vault. |
| [Authorization](editor-authorization.ts) | Match the current network admissions and local offer to both editors. |
| [Editor links](editor-links.ts) | Relay signed decisions over negotiated browser catalogs and maintain per-peer grants independently of presence and backup receipts. |
| [Exchange](../../shared/sync/src/exchange.ts) | Request missing snapshots, stage competing versions and confirm committed heads through the host interface. |
| [KDBX merge](../../core/vault/src/comp/app/vault-merge.ts) | Compare the two snapshots with their common ancestor and preserve deletion records and unresolved edits. |

Start with `bun run test:mesh members conflicts sync`. For in-process tests,
run `bun test extensions/keewebx-mesh/tests/headless-sync.test.ts`. This suite
opens encrypted KDBX files and drives the exchange through JavaScript with
in-memory storage and delivery. It does not need a Headless server.
For real browser WebRTC, run the [focused Firefox and WebKit test](../../e2e/CORE_CI.md#firefox-to-mobile-webkit)
with the `@member-sync` filter.

## Sharing through Headless (Beta)

Network membership identifies devices. The original vault owner decides
which of those devices can access the vault. A network ownership transfer
does not issue a vault grant. Private vaults issue no offers, and a
backup-only vault sends no recipient grants to the node.

When adding a member, keep the network owner's Mesh session open until
both the new device and Headless have received their private connection
details. A signed list of names alone cannot establish a new connection.
Compatible Headless versions acknowledge installation after saving all
browser connections. The owner retries an unacknowledged delivery once
after five seconds. An older node does not send this acknowledgement.

Once introduced, a member can reconnect to Headless with both owners
offline. An authorized member can forward the signed roster after a
Headless restart. Each device shows its own connection to Headless.
In **Mesh → Devices**, use **Retry connection** on one device to renew
discovery without interrupting healthy sessions. Keep the app in the
foreground while it connects, especially on mobile.

The device list, connection status and backup receipts update independently.
**Refresh** reads the local directory and checks each device in parallel.
A device that misses the five-second deadline shows **No reply yet** while
normal retries continue. This check cannot create or erase a backup receipt.

On a short tab switch, Mesh can reuse surviving connections and discovery
for up to five seconds. A reload always reconnects and authenticates each
device. **Last connection** shows a recent Direct or Relay path for up to
five seconds. It grants no relay access and never counts as online.

Mesh defaults to **Direct only**. On a host that offers TURN, both devices
must allow the relay. For a network where direct connections often fail,
open **Mesh → Settings → Advanced settings** and select **Relay only** after
allowing the relay. It applies to this device, including its Connect sessions.
The other device may keep automatic fallback. Discovery still runs, but this
device sends no direct ICE candidates and cannot use a direct data channel.
If the relay is unavailable the connection fails. Clear **Relay only** to
try direct first again, or select **Direct only** to withdraw relay consent.

For a received vault, a matching backup remains visible when the original
owner disconnects. If the owner listed a connected node but the node has
yet to confirm the backup, the vault shows **Backup not confirmed**. This
display hint expires with the node session or the next catalog update.
The node can list other authorized editors for the
same snapshot. Their presence alone never counts as a version confirmation.
Membership changes can require the vault owner to renew a grant.

For a shared vault, Headless accepts edits from authorized members and
compares their parent version with the latest shared version in SQLite.
A competing save is retained separately. An unlocked browser merges the
current version against its local checkpoint. A storage receipt never
advances a browser's direct sync confirmation.

Run `bun run test:mesh sync conflicts headless` to exercise this path.
[The offline exchange test](tests/member-exchange.test.ts) closes the
original session, edits real KDBX files in two isolated browser models
and uses a single Headless SQLite store. It checks simultaneous saves,
independent edits and conflicting values over in-memory channels.
[The owner tests](tests/owner-merge.test.ts) cover replay after restart,
direct sync arriving first and changes based on another member's edit.

## Version history (Beta 13)

Use the **Versions** tests to check the optional history exchange. In the browser,
open **Mesh → Vaults** on the device that owns a shared vault, expand the vault
and check **Also share version history**. The vault must be shared with the whole
Mesh and have at least one other browser member. Owning the Mesh alone gives
no control over another member’s vault history.

- Editors record local saves, merges and received changes in IndexedDB. Each
  shared vault keeps up to 50 changes and 64 MiB of prior encrypted copies.
  Comparisons run locally on demand. The timeline displays the editing
  device when known, the time and the affected fields. If authorship is
  unavailable, it shows an unknown device and the local recording time.
- After the current version is confirmed, the original owner can offer
  earlier versions in sequence. A recipient asks for missing copies one at
  a time. Reconnecting resumes from the copies already saved. The owner
  may have gaps, including edits made offline on another device.
- Turning the option off stops further history delivery. It does not erase
  copies already received or remove entry history embedded in a KDBX file.
  Private Headless backups and manual browser backups stay separate.

The browser tests in [next-keewebx-mesh.spec.ts](../../e2e/core/next-keewebx-mesh.spec.ts)
cover two editors, reopening offline and a member joining later.

## Adding a case

For a rule with a known input and output, test the module directly. For example,
[`planPublication`](revisions/publication-plan.ts) selects ancestors before
storage runs. [`retainedNoteDecision`](../../core/vault/src/comp/app/note-replay.ts)
checks whether replaying an older edit would undo a reviewed change. The
[invitation controller](network/catalog-invitation.ts) accepts a session so
tests can choose the order of events. Register new files in
[`scripts/test-mesh.ts`](../../scripts/test-mesh.ts). A [coverage check](../../scripts/tests/test-mesh.test.ts)
checks the file list for this extension and the shared sync package.

For a sequence of user actions, start with [the multi-editor scenarios](tests/headless-sync.test.ts).
Each editor begins with an independent copy of one KDBX file and its own
peer records. Each exchange reopens the saved bytes and runs the app's vault
host, exchange protocol and merge code. Tests can deliver a message, drop a
receipt, choose a conflict resolution and read the final database directly.
The editor shell, storage and message queue run in memory. These cases
start after pairing and require no browser or discovery service.

The [inbox test](../../companions/headless/tests/inbox-kdbx.test.ts) writes real
KDBX snapshots through a separate Bun process. It restarts the worker, repeats
a delivery, restores both a single tip and a fork from backups, then opens the
exported files and compares their contents and history.

Use [browser tests](../../e2e/exchange/README.md) for file selection, settings,
IndexedDB transactions, discovery and the connection between actual clients.
The [history recovery guide](../../docs/kdbx-round-trip.md#can-another-editor-help-restore-missing-versions)
describes the steps an editor sees in the app.
