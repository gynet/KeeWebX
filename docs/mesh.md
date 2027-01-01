# Share a vault with Mesh (Beta)

A family might share one vault across a phone and a laptop, keep a second private and send a third to a Mac mini for backup. Each vault has its own setting. Open [KeeWebX](https://keewebx.app/app) 0.5 or later and try the built-in **Mesh (Beta)** extension with a new test vault. Sync is off by default. Keep a separate KDBX backup before using real data.

The Beta site and the main site have separate browser storage and device identities. Before switching sites, download an encrypted KDBX backup. Join from the new site as a new device. If the old site owns the network, keep it available to approve the new device and transfer ownership.

## Connect two devices

On both devices, choose **Set up Mesh** on the start screen or **Extensions → Installed → Mesh (Beta)**. In **Devices**, turn on **Enable device sync**. With a vault open, use the four connected dots in the toolbar to return to Mesh.

<details>
<summary>Find Mesh in Extensions and on the phone toolbar</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/mesh-extensions-dark.png">
  <img src="../screenshots/mesh-extensions-light.png" width="320" alt="Mesh in the built-in extensions list, between Linked local file and KeeWebX Connect">
</picture>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/mesh-toolbar-dark.png">
  <img src="../screenshots/mesh-toolbar-light.png" width="320" alt="Mesh in the phone toolbar between Password generator and Lock">
</picture>

</details>

- **Create network** starts a new Mesh. Choose this once, on a device you keep handy, such as your phone. It becomes the network owner and approves new members.
- **Join existing network** connects a new device to a Mesh you already have. Choose this on the new device, including when you have an invitation file.

On the device already in the Mesh, choose **Add device**.

1. Between two browsers, including a [Connect browser](#fill-one-test-login-with-connect-beta-preview), choose **Show QR code** on either screen and **Scan QR code** on the other. For [Headless](../companions/headless/README.md#start), use the network owner’s device to scan the terminal’s QR or open its invitation file.
2. Check the role and compare the codes on both screens. Confirm on **both devices** only if the role is what you expected and the codes match. Cancel if anything looks wrong.
3. A regular member can help another phone, tablet or computer request access. Keep both the member and the network owner online so the request reaches the owner. The owner must approve it in **Mesh → Devices** within 24 hours. After approval, keep the new device and the owner online together to finish joining.
4. Check **Mesh members**. Each vault’s original owner still controls its sharing. Admission alone grants no access to private vaults.

**Who can add what?** Only the network owner can admit members, add a Headless backup node or pair a Connect browser. A Headless node stores encrypted backups. A Connect browser can request individual fills after the vault owner grants permission. Neither role can manage the network.

**What does the QR code prove?** It lets two devices start a temporary connection. They exchange signed role declarations before showing the comparison code. A signature proves control of a device key. A name or role alone cannot tell you who holds the device. Compare the codes directly with someone you trust and check the permissions before confirming.

**No camera?** Below the QR code, choose **Download invitation**. On the other device, choose **Join existing network** or **Add device**, then **Choose QR photo or file**. You can also use **Enter code manually**. Keep the invitation private. The same role and code checks apply.

**Older versions.** The updated app can still read supported older invitations. New `kwx4` codes never fall back to an older pairing protocol. If the other device cannot read a new code, update it and start again. Existing saved pairings survive the update.

<img src="../screenshots/mesh-devices.png" width="640" alt="A laptop connected to the iPhone network owner and a Headless Mac mini">

## Manage the network

Open **Mesh → Settings → Network management**. The network owner can offer ownership to an eligible online browser member. The other device must accept. Transferring network ownership leaves each vault owner and its sharing permissions unchanged.

In the [Connect preview](../scripts/connect-beta), transfer invalidates browser pairings and autofill permissions. Pair with the new network owner, then ask the vault owner to allow the browser again.

The owner can also **Dissolve network**. Other members can **Leave network**. Leaving, removal or dissolution stops future sync once a device learns of the change. Received vaults stay on that device as local copies, with their saved history and any pending conflicts. You can unlock a stopped copy with its usual credentials. Use **Mesh → Vaults → Local copies** to download a backup or explicitly delete that copy. Independent local backup connections keep their own settings.

## Fill one test login with Connect (Beta preview)

On the Beta build, enable **Connect → Autofill via Mesh**. Follow the [Firefox setup guide](../scripts/connect-beta) and use [the test page](https://beta.keewebx.app/connect/demo.html) with synthetic credentials only. The page can read filled values.

1. The network owner opens **Mesh → Devices → Add device**. Show the QR code on either the Firefox demo or the owner’s device and scan it with the other. Verify the autofill-only role and the exact site. Compare the codes and confirm on both devices.
2. The vault owner opens **Mesh → Vaults**. If the saved vault is collapsed, select its name or gear. Under **Allow Autofill**, match the browser’s key suffix with the one on the test page and check that browser. The info icon explains which account details the browser can see before approval. **Share with linked devices** controls two-way vault sync separately.
3. For each request, review the site and account on an unlocked, authorized device. Choose **Allow once** or cancel. After permission updates arrive, an authorized member can approve while the owner is offline. Direct autofill works without Headless.

This browser can request one login. It cannot receive the vault, its history or its backups. To withdraw permission, uncheck the browser in that vault. To remove it from the network, use **Mesh → Devices**. Offline members apply the change when it reaches them.

## Choose what to share

Create a new test vault and save it in the browser. Mesh needs a writable browser vault. The built-in demo, WebDAV vaults and vaults linked to local files cannot be shared directly. On the device that owns the open vault, go to **Mesh → Vaults** and expand its card.

| Choice | Where the saved vault goes |
| --- | --- |
| **Private** | No Mesh member receives a new copy. |
| **Backup only** | Headless stores encrypted copies. Other members cannot fetch the vault through Mesh. |
| **Share with all members** | Current browser members can receive and edit the vault. Use this only with trusted devices. An authorized Headless node can also hold backups and exchange edits. |

Joining a network does not grant vault access. If **Partially shared** appears, unlock the vault on the device that owns it. Choose **Mesh → Devices → Review vault sharing** or go to **Mesh → Vaults**. Expand the new device's row, verify the device and select only the vaults it should receive. Nothing is checked by default. Private vaults and vaults used only for backup stay out of this review.

On a new member, choose **View shared vaults** to check for offers. Keep the devices online while KeeWebX checks. If no vaults are shared, ask the vault owner to grant access to this device.

A Headless node must receive the change before it can enforce a revocation. Turning off sharing cannot erase copies another device already received.

**Check old connections separately.** The choices above apply to Mesh members. **Share with linked devices** and **Local backups** have independent switches and can still send copies when you select **Private**.

**Check what history you send.** When you first share a vault with all members, authorized browsers automatically receive available earlier versions after confirming the current copy. These versions may contain old passwords and deleted entries. Existing shares keep their history permissions. Entry history saved inside the KDBX always travels with the file. No extra invitation is needed.

On the other device, open **Mesh → Vaults → Available vaults**. Choose the shared vault and unlock it with its normal credentials. Edit a sample entry, save it and check that the other browser shows the change.

## Check which version arrived

The green dot next to **Online** means a device is connected. Check **Sync** for browser confirmations and **Backup** for backup nodes. An original owner outside the sync group appears under **Device status**. Its connection status does not affect the backup count. The Headless receipt **Backup confirmed for this version** means the node stored that version. After another save, wait for the corresponding new receipt before relying on the backup.

<img src="../screenshots/mesh-backup.png" width="370" alt="Travel is set to Backup only. The Mac mini has confirmed this version.">

If a device shows an older receipt, keep the saving browser open with the vault unlocked and reconnect the node. Check that the vault is shared with that device. After an upgrade or membership change, reconnect the original browser with the vault unlocked to refresh grants.

## Use a backup while the original browser is offline

[Set up Headless](../companions/headless/README.md#install-or-upgrade) on a computer you manage. Leave the original browser online until the node receives both a snapshot and permission for the receiving member. A device under **Local backups** needs to [join the Mesh](../companions/headless/README.md#move-a-local-backup-into-mesh) before other members can use it.

For a shared vault, **Via … · Last backup** offers the latest available backup from the original browser. Unsaved changes and changes that never reached the node will be absent. After unlock, the browser checks for other members' edits. The browser can merge independent changes. Review conflicting edits before choosing which value to keep. Headless cannot unlock the vault or resolve conflicts.

## Recover from disk

1. Copy the relevant KDBX files from the node's `backups/` folder to a separate location. Keep the originals intact. Look for files named `Member <id> - <name>.kdbx` too. They may contain edits made while the original browser was offline.
2. Open each copy with the password and any key file used for that version. Check recent edits from each device. A file with the original vault name may be missing a member's latest change.
3. Preserve both copies if they differ. Review and merge the changes in an unlocked browser before replacing any file. If automatic KDBX copies are disabled, follow the [storage and recovery guide](../companions/headless/STORAGE.md).

## When devices cannot connect

Mesh uses discovery services to help devices find each other. If they find each other but cannot connect directly, check **Mesh → Settings → Connection settings** on both devices. **Direct only** is the default.

On the official [stable](https://keewebx.app/app) and [Beta](https://beta.keewebx.app/app) sites or their installed web apps (PWAs), allow **KeeWebX Relay (Beta)** on both devices to try TURN when a direct connection fails. The relay forwards encrypted traffic without storing your vault. For downloaded copies, localhost or self-hosted sites, use a direct connection or [configure your own TURN server](self-host.md#keewebx-mesh-on-restricted-networks).

If the screen says the network owner must approve, open **Mesh → Devices** on the owner's device. Changing relay settings will not grant permission.
