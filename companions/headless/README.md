# KeeWebX Headless

## Install or upgrade

Download the [Beta 10 archive](https://github.com/gynet/KeeWebX/releases/tag/v0.5.0-beta.10)
for your machine and its matching `.sha256` file. The executable includes its runtime.

| Platform | Archive |
| --- | --- |
| Apple silicon | `keewebx-headless-v0.5.0-beta.10-macos-arm64.tar.gz` |
| Intel Mac | `keewebx-headless-v0.5.0-beta.10-macos-x64.tar.gz` |
| Linux x64 | `keewebx-headless-v0.5.0-beta.10-linux-x64.tar.gz` |
| Linux ARM64 | `keewebx-headless-v0.5.0-beta.10-linux-arm64.tar.gz` |

The macOS builds have no Developer ID signature or notarization. Linux requires
glibc, and x64 requires SSE4.2. For a **KeeWebX Headless** workflow artifact,
extract the outer ZIP first.

In the download folder, verify and unpack the archive. This example uses an
Apple silicon Mac. Substitute the matching filename for a different machine.

```sh
archive=keewebx-headless-v0.5.0-beta.10-macos-arm64.tar.gz
shasum -a 256 --check "$archive.sha256" && tar -xzf "$archive"
```

For an upgrade, stop the previous process with Ctrl+C. Keep your existing
profile and store. Run the new executable as the same user, with the same
`--dir` or `--config` if you used one. Check the build with
`./keewebx-headless --version`. If an upgrade unexpectedly shows a pairing
QR code, stop and check the account and original paths before continuing.
With `--dir`, use the parent of `profile/` and `store/`.

## Start

Open a terminal in the extracted package and run

```sh
./keewebx-headless start
```

1. On first use, open **Mesh** on the network owner's browser. If this
   is a new network, select **Create network**. Choose **Add Headless**
   and scan the QR code within ten minutes. Compare the two codes.
   Type `yes` on the node only if they match.
2. Keep the command running. Mesh recognizes new Headless pairings
   automatically. For existing pairings, check that the type in **Mesh**
   is **Headless**. The browser reconnects even if all vaults are locked.
   **Online** indicates that the device is reachable.
3. Unlock the vault you want to share. Under **Vaults**, check
   **Share with all members**. This includes all currently paired eligible
   devices. Headless stores backups, while browsers can sync edits.
   Pairing alone transfers no files. Check for **Backup confirmed for this version**
   in the browser after saving a change.

Use Ctrl+C to stop. Run the same command to reconnect with the saved pairing.
An offline peer is retried automatically. A restart does not require a new QR code.

On an owner-managed network, Headless also listens for removal by the owner.
An offline node needs to receive the notice after reconnecting. Once the node
records removal, it stops and will not reconnect on restart. Stored backups
remain available. Run `unpair` before adding the node to another network.

## Confirm a backup

Headless receives encrypted KDBX copies when you reconnect, change sharing
or save an updated vault. It verifies each copy in SQLite and keeps the
revision history. The terminal prints `Snapshot saved.` for a new revision
or `Snapshot unchanged.` when the latest revision already matches.

**Automatic KDBX files** are enabled by default starting in Beta 10.
Look in `~/keewebx-db/backups/` or in `backups/` under your configured `dir`.
Each shared vault gets a standalone `.kdbx` on its next sync, even if
nothing changed. Open a copy with the vault's original password and any
other required factors. See [file locations and recovery](STORAGE.md#automatic-kdbx-files)
for older configurations, duplicate names and local edits.

**Online** indicates a live connection. **Backup confirmed for this version**
means the browser received a receipt for the current saved version.
With automatic files enabled, Headless waits for the KDBX file to be
current before sending that receipt. If you see
**Unsaved changes**, save first. If **Backup not confirmed** persists, check
sharing, reconnect and wait for the receipt. Use the current Beta on both
ends for live updates and receipts.

Headless cannot unlock vaults, merge edits or send stored copies back to
peers. Keep an independent backup. See [storage maintenance](STORAGE.md)
for export and recovery instructions.

## Connection

You can close the Mesh panel. Keep the app tab visible. Device discovery
and presence work with the vault locked. Unlock an authorized vault to
send updates. A hidden tab can pause delivery. Both devices need internet
access for Mesh discovery, even on the same LAN.

Each connected device checks the session independently. Headless waits
15 seconds and the visible browser waits 25 seconds after the handshake
and after each reply. A failed probe or 12 seconds without a reply triggers
reconnection. Sleep can delay these checks. The node checks the connection
again after a long pause or a network change.

When discovery goes quiet, a paired device can refresh its subscription
after 3 seconds. All peers in the same running client share one early
refresh per discovery service per minute. The ordinary renewal still runs
around 30 seconds from the start, then after 90 seconds, 4 minutes and
at most every 10 minutes. An explicit rate limit pauses renewals and
disables the early refresh for 15 minutes. A working session keeps its path.

Both devices need a common discovery service that forwards their messages.
A subscription receipt alone cannot confirm presence or trigger TURN.
An older browser may have saved only two of the three current discovery
services. Review the addresses in **Mesh → Settings → Advanced settings**.
Changing discovery services keeps your pairing and backups.

Compare the UTC events from **Mesh → Settings → Network diagnostics → Copy log**
with the node's local `profile/diagnostics.jsonl`. The browser retains up to
160 recent events from the last 30 minutes in the current tab. The number
`relay` is the position in the local discovery list. `peerSlot` is a local
counter. Compare times and events across devices, not these counters.

For fallback, go to **Mesh** on [KeeWebX Beta](https://beta.keewebx.app/app)
and allow **KeeWebX Relay (TURN)** when a direct connection fails.
Headless allows this by default. The browser must opt in. The standalone
web download supports direct connections with Headless.

Both sides try a direct connection first. A failed direct negotiation with
a discovered peer can trigger a request for temporary relay access. Access
lasts up to **2 hours in the browser** and **24 hours on Headless**. The
node shares access across its sessions in memory. It requests a replacement
only when a failed direct attempt needs one. Idle nodes do not renew access.

Service limits apply. The terminal prints `Mesh connected via KeeWebX Relay.`
when the node uses the relay.

## Unpair

```sh
./keewebx-headless unpair
```

This forgets all local pairings for the configured profile. It keeps the
device identity, SQLite history and KDBX files. Remove the device in the
other browser before pairing again. The next start displays a new QR code.

## Optional settings

No configuration file is required. To keep settings and data together,
create `~/keewebx-db/config.json` in a new directory or one that already
contains your `profile/` and `store/` folders. Keep any existing options.

```json
{"dir":"."}
```

```sh
./keewebx-headless start --config "$HOME/keewebx-db/config.json"
```

The dot resolves to the directory containing the settings file.
`profile/`, `store/` and `backups/` are siblings. Keep the internal
`store/config.json` intact. Changing `dir` does not move existing data.
Use the same `--config` for restarts and `unpair`.

Alternatively, `./keewebx-headless start --dir ~/KeeWebX` uses the same
layout under `~/KeeWebX` and ignores settings files.

### Name this node

By default the node suggests **Headless** to other devices. It never uses
your computer's hostname. To distinguish multiple nodes, choose a name in
`~/.keewebx-headless.json`. For example, a node already using `~/KeeWebX`
can use these settings.

```json
{ "dir": "~/KeeWebX", "name": "Home backup" }
```

Restart with `./keewebx-headless start` without `--dir` so the node reads
the file. Keep the same storage settings you used before. Compatible peers
receive the suggested name during pairing and on reconnection.

### Configuration reference

For separate locations, omit `dir` and put only the
settings you want to change in `~/.keewebx-headless.json`. For example,
to reuse a profile created with a custom path in Beta 1, use

```json
{ "profile": "/path/to/existing/profile" }
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `dir` | Omitted | Common parent for `profile/`, `store/` and `backups/`. Omit `profile` and `store` when using this option. |
| `name` | `Headless` | Suggested device name, 1 to 50 characters |
| `profile` | `~/.keewebx-headless` | Device identity and saved pairings |
| `store` | `~/.keewebx-headless-store` | Encrypted snapshots and local history |
| `kdbxBackups` | `true` | Set to `false` and restart to stop updating standalone files. SQLite history continues and existing files stay in place. |
| `invitationFile` | Omitted | Also write the first invitation to a new file for import |
| `relay` | `true` | Set to `false` to use direct connections only |
| `stun` | Mesh default | Optional array of STUN URLs for direct connection discovery |
| `diagnostics` | `true` | Set to `false` to stop writing local diagnostic logs |

Use separate directories for the profile and the store. The parent directories
must already exist. Both commands accept `--config <file>`. Relative paths
are resolved from that file's directory. For an invitation file, choose a new
name and delete it after use. Keep invitations and the profile private.

## Local diagnostics

The node writes one JSON record per line to `diagnostics.jsonl` in the
profile directory. With `--dir ~/KeeWebX`, look in `~/KeeWebX/profile/`.
It keeps the previous file as `diagnostics.1.jsonl`. Each file is limited
to 512 KiB and is readable only by the account running the node.

Records include a UTC timestamp, event name, elapsed time and, where relevant,
durations, retry delays, relay lifetimes or a fixed reason. For example,
`heartbeat.ack` records a reply, `webrtc.direct` and `webrtc.relay` show
the path used, and `snapshot.confirmed` records a receipt sent by the node.
`kdbx.updated`, `kdbx.current` and `kdbx.failed` report the standalone file result.
Logs omit device identifiers, addresses, file paths, vault contents, invitation
codes and relay credentials. If logging fails, the node disables logging for
that run and continues.

To turn logging off while keeping a single directory, put
`{ "dir": "~/KeeWebX", "diagnostics": false }` in `~/.keewebx-headless.json`
and start without `--dir`. Existing logs remain in place.

## Build from source

To build locally, use Bun 1.3.11. Run `bun install --frozen-lockfile` at the
repository root. From `companions/headless`, run `bun run build:cli`,
`bun run build:native` and `bun run package:native`. The package appears
in `dist/`.
