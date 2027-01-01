# KeeWebX Headless

## Install or upgrade

Use the **Mesh (Beta)** extension in [KeeWebX](https://keewebx.app/app) 0.5 or later with Headless 0.5.2 Beta 13.
Download the [0.5.2 Beta 13 archive](https://github.com/gynet/KeeWebX/releases/tag/v0.5.2-beta.13)
for your machine and its matching `.sha256` file. The executable includes its runtime.

| Platform | Archive |
| --- | --- |
| Apple silicon | `keewebx-headless-v0.5.2-beta.13-macos-arm64.tar.gz` |
| Intel Mac | `keewebx-headless-v0.5.2-beta.13-macos-x64.tar.gz` |
| Linux x64 | `keewebx-headless-v0.5.2-beta.13-linux-x64.tar.gz` |
| Linux ARM64 | `keewebx-headless-v0.5.2-beta.13-linux-arm64.tar.gz` |

The macOS builds have no Developer ID signature or notarization. Linux requires
glibc, and x64 requires SSE4.2. For a **KeeWebX Headless** workflow artifact,
extract the outer ZIP first.

In the download folder, verify and unpack the archive. This example uses an
Apple silicon Mac. Substitute the matching filename for a different machine.

```sh
archive=keewebx-headless-v0.5.2-beta.13-macos-arm64.tar.gz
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

1. On first use, open **Mesh → Devices** in the network owner's browser and
   turn on **Enable device sync**. For a new network, select **Create network**.
   Choose **Add device → Scan QR code** and scan the terminal's QR code
   within ten minutes. If you configured `invitationFile`, choose **Add device →
   Choose QR photo or file** instead. Check that the browser identifies a
   Headless backup node and the terminal shows the network owner. If the codes
   match, confirm in the browser and type `yes` in the terminal.
2. Keep the command running. Check **Mesh → Devices → Mesh members**.
   The browser reconnects even with all vaults locked. Adding a device
   shares no vaults.
3. On the browser that owns the vault, unlock it and choose a
   [sharing option](#choose-who-receives-a-vault) under **Mesh → Vaults**.

The QR code starts a temporary connection. The browser and node sign their roles
before you see a comparison code. A signature proves control of a key. Verify
that you are pairing with the intended owner by comparing both screens. The
network owner can add this node for encrypted backups. A regular member
cannot enroll it. The node cannot unlock vaults or manage the network.

Use Ctrl+C to stop. Run the same command to reconnect with the saved pairing.
An offline peer is retried automatically. A restart does not require a new QR code.

Existing profiles retain their pairings after an upgrade. The updated browser
can read older Headless invitations. A new `kwx4` invitation cannot switch to
an older protocol. If the browser cannot read it, update the browser app and
try again. Keep the existing profile and backups.

On an owner-managed network, Headless also listens for removal by the owner.
An offline node needs to receive the notice after reconnecting. Once the node
records removal, it stops and will not reconnect on restart. Stored backups
remain available. Run `unpair` before adding the node to another network.

## Move a local backup into Mesh

Upgrading preserves existing links. A node under **Local backups** still
backs up only its original browser. Skip these steps if you want to keep
it that way or if the node already appears under **Mesh members**.

1. Use the original browser profile. If its only link is a legacy Headless
   node, choose **Create Mesh to invite devices** to become the owner.
   Under **Local backups**, expand **Add this backup device to Mesh**.
   Keep the browser entry. Only the Mesh owner can make this change.
2. Confirm this browser is the node's only connection. Stop Headless.
   Run `./keewebx-headless unpair`, then `./keewebx-headless start` with
   the **same** `--dir` or `--config` on both commands. `unpair` removes
   every connection in that profile and keeps the identity and backups.
3. In the owner's browser, choose **Mesh → Devices → Add device → Scan QR code**.
   Check that the role is Headless and compare the codes before confirming on both sides.
   Choose **Add to Mesh** when prompted.
   Verify the node appears under **Mesh members** and choose the vaults again.

## Choose who receives a vault

The Mesh owner manages membership. Each vault's original browser controls
its sharing. Headless stores encrypted snapshots and cannot own the Mesh,
unlock a vault or merge edits.

| Option | Effect |
| --- | --- |
| **Private** | Keep this vault on this device and stop Mesh transfers. |
| **Backup only** | Send encrypted copies to Headless. Other browsers cannot download or edit this vault through Mesh. |
| **Share with all members** | Allow every current browser member to edit the vault and exchange updates through Headless. Choose this only for trusted devices. |

With only Headless members, use the **Backup only** checkbox.
**Partially shared** preserves the existing selection until you change it.
Local backups have separate controls. Changes take effect on the node
when it receives them. Stopping sharing cannot recall downloaded copies.

## Open a vault while its original browser is offline

With **Share with all members**, leave the original browser open until
Headless receives both the saved snapshot and permission for the receiving
browser. On that browser, open **Mesh → Vaults → Available vaults**.
**Via … · Last backup** identifies the node. Choose **Open shared vault**
and unlock it as usual. The original browser remains the vault owner.

The first download contains the last backup from the original device. Once
unlocked, the browser checks for newer edits from other members. Open vaults
check for updates on the active connection about every 15 seconds. A local
save can trigger an earlier exchange. Use Beta 16 or later on all devices.
After upgrading or changing membership, reconnect the original browser
with the vault unlocked to refresh permissions. Review **Partially shared**
before including new members.

Each member sends a saved copy with the version they edited. Headless keeps
the original backup and member revisions separately. A save based on the
current shared version advances it. A competing save stays available for
merging. The browser can combine independent changes automatically. If two
edits disagree on the same field, review both versions before choosing one.
When the original browser returns, unlock the vault to collect pending edits.
Sharing version history remains a separate choice.

The Mesh confirmation count covers editors. Each Headless row reports
backup status separately. A backup receipt means the node stored that
version. Other browsers may still be offline or reviewing changes.

After a restart, Headless waits for the Mesh owner or a previously
connected browser member to send the signed member list. It verifies
the list before offering backups again. Older profiles may only remember
the owner. Connect to the owner once after upgrading to restore the
other member connections.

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

Keep an independent backup. See [storage maintenance](STORAGE.md)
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
refresh per discovery service per minute. Headless and the browser renew
silent subscriptions to one another around 30 seconds from the start
and every 90 seconds afterward. An answer in progress can extend that
window. An explicit rate limit pauses renewals and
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

For fallback, open **Mesh → Settings** on [KeeWebX](https://keewebx.app/app)
or [KeeWebX Beta](https://beta.keewebx.app/app), or in the web app installed
from either site. Allow **KeeWebX Relay (TURN)** when a direct connection fails.
Headless allows this by default. The browser must opt in. Downloaded and
self-hosted web apps connect directly to Headless.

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
device identity, SQLite history and KDBX files. The next start displays a
new QR code. When [moving a local backup into Mesh](#move-a-local-backup-into-mesh),
keep its browser entry. Otherwise, remove the old device in the browser
before adding it again.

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
| `identitySecretFile` | Omitted | External secret for a new profile's encrypted signing key. Set before first start. |
| `store` | `~/.keewebx-headless-store` | Encrypted snapshots and local history |
| `kdbxBackups` | `true` | Set to `false` and restart to stop updating standalone files. SQLite history continues and existing files stay in place. |
| `invitationFile` | Omitted | Also write the first invitation to a new file for import |
| `connectQuery` | `false` | Experimental live Connect forwarding in prototype builds. Requires a verified roster and a separate signed grant. |
| `connectPushReceiver` | Omitted | Optional wake for one approving Member. Requires `connectQuery` and the Member's full public identity key (130 lowercase hexadecimal characters starting with `04`). |
| `relay` | `true` | Set to `false` to use direct connections only |
| `stun` | Mesh default | Optional array of STUN URLs for direct connection discovery |
| `diagnostics` | `true` | Set to `false` to stop writing local diagnostic logs |

The optional [Connect prototype](../../shared/connect#live-member-approval) runs inside the
Mesh session. It opens no HTTP query endpoint. Headless holds pending authorizations only in
memory and forwards a signed request to a single designated Member. That Member must be
online, have the vault unlocked and approve the login. The reply is encrypted for the client.
Restarting the node or replacing the signed roster drops pending authorizations. Existing
backup and restore operations work with this option off.

With `connectPushReceiver` configured, Headless offers a separate Web Push key only to the
selected Member over its authenticated Mesh channel. The Member must opt in and return a
matching subscription. After verifying a single-use delegated request, Headless can send
an empty wake to the subscription's push service. The service sees the sender's IP address,
timing and subscription endpoint. No site, account, vault or login value is sent. The
wake cannot unlock or approve anything. Direct Sites queries use a separate route.

The sender limits attempts to one per 30 seconds and drops duplicate request IDs for five
minutes. It does not retry. Keys and subscriptions live in memory. Restarting the node,
changing the Member admission or revoking a subscription requires a new binding. Remove
`connectPushReceiver` and restart to turn off sending. A queued wake may still arrive.

Use separate directories for the profile and the store. The parent directories
must already exist. Both commands accept `--config <file>`. Relative paths
are resolved from that file's directory. For an invitation file, choose a new
name and delete it after use. Keep invitations and the profile private.

### Keep the same device when upgrading (source build)

Stop Headless and back up the complete profile and store before upgrading.
Restart with the same account and the same `--dir` or `--config`. A legacy
profile keeps its `device.v1` identity and existing `.peer` records in place.
There is no migration prompt or new pairing step. If a paired node unexpectedly
shows an invitation, stop it and check the profile path before continuing.

Only a new, empty profile gets `identity.json` (public metadata),
`identity.key` (PKCS#8 DER) and JSON pairing records. Earlier binaries that
expect `device.v1` cannot use this format. Protect the entire folder. The
default key and the pairing secrets are readable by the account running
Headless. Keep the directory at mode `0700` and its files at `0600`.

To encrypt a **new** signing key, generate 32 random bytes as 64 hexadecimal
characters with `openssl rand -hex 32` and save them privately in a separate
regular file (mode `0400` or `0600`, no links). Keep it outside the profile,
store and backups. Supply its path in your settings before first start.

```json
{ "dir": "./node", "identitySecretFile": "/run/secrets/keewebx-identity" }
```

Use the same `--config` for `start`, `devices` and `unpair`. The `--dir` option
ignores the settings file. Back up the secret separately. This setting covers
only the signing key. It cannot convert existing identities or encrypt pairing
records. Keep your KDBX password and any key file separately as well.

If identity files are missing, inconsistent or unreadable, restore the complete
matching profile and its original secret if configured. Avoid deleting individual
files or starting a second node with the same profile. A KDBX backup alone
cannot restore a device pairing.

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

For a local compatibility check, pass the Headless directory from a trusted
legacy checkout and the absolute paths to your Bun executables. The first
runtime creates the legacy fixture. Each runtime then opens both the original
and a restored copy of every fixture in separate processes.

```sh
bun tests/profile-upgrade.ts /old/companions/headless /bin/bun-1.3.11 /bin/bun-1.4.5 /bin/bun-1.5.0
```
