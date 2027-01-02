# <img src="core/ui/assets/keewebx-logo.svg" width="36" height="36" alt="" align="top"> KeeWebX

**[KeeWebX](https://keewebx.app/) is a free, open-source, KeePass-compatible password manager for the web.** Open your vault in a browser on your phone, tablet, or computer. Edit it offline, without a KeeWebX account. Your vault stays on the devices and storage you choose.

[![Try the demo](https://img.shields.io/badge/demo-keewebx.app%2Fdemo-f5b324?style=flat-square)](https://keewebx.app/demo)
[![Latest stable release](https://img.shields.io/github/v/release/gynet/keewebx?style=flat-square)](https://github.com/gynet/keewebx/releases/latest)
[![License: MIT](https://img.shields.io/github/license/gynet/keewebx?style=flat-square)](LICENSE)

[Open your vault](https://keewebx.app/app) · [Try the demo with sample data](https://keewebx.app/app?demo=1) · [Download for offline use](https://github.com/gynet/keewebx/releases/latest) · [Self-host](docs/self-host.md)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/new-desktop-dark.png">
    <img src="screenshots/colorful-tags.png" alt="KeeWebX on desktop with a KeePass vault open and entries organized by tag" width="72%">
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="screenshots/new-phone-dark.png">
    <img src="screenshots/phone-demo.png" alt="KeeWebX showing the same demo entry on a phone" width="22%">
  </picture>
</p>

## Web-centric by design

Use the same editor on [keewebx.app](https://keewebx.app/app), on your own static host, or from a downloaded copy. Your vault stays in the KeePass file format, so you can open it again in KeePass after editing it in the browser.

Your browser encrypts and decrypts your vault on your device. Opening a local file doesn’t upload it to KeeWebX. You choose where to save it.

### Where your changes go

| Storage | What happens when you save |
| --- | --- |
| Browser storage | KeeWebX saves an encrypted copy in this browser. Use **Download KDBX** to save a separate file. |
| Linked local file | In supported desktop browsers such as Chrome and Edge, choose **Link to local file** and grant write access to update the selected file on disk. |
| WebDAV | Sync the encrypted vault with your own server, including Nextcloud or Synology. |

Keep an independent backup of your `.kdbx` file. Clearing site data can remove the browser copy.

## Core features

- Open local KDBX files, use password and key-file combinations, configure supported passkeys, and work with multiple vaults.
- Open, drop, or create a vault in browser storage. In Chrome or Edge, check **Link to local file** and select the KDBX you opened. For a new vault, choose **Settings → Database → Download KDBX** first, then link that download. Future saves update the selected file.
- Edit entries, protected and multiline fields, groups, tags, expiry dates, icons and templates. Restore entry history, manage attachments, and choose from themes including the original color palettes.
- English and the Light and Dark themes are built in. In **Settings → Appearance**, choose **System** to follow your device. Select **Install** to apply a [language pack](extensions/languages) (French, German, Italian, Simplified Chinese, Spanish or Vietnamese) or a vault workspace theme. The same signed packs are available in **Extensions → Marketplace** and work offline after installation.
- Search selected fields, protected values and history with explicit options. Use keyboard shortcuts, sorting, color filters and mobile navigation.
- Generate passwords, manage OTP credentials, review password warnings, and import or export supported formats.
- Save to WebDAV, see per-vault synchronization state, recover from offline or failed saves, and explicitly save or discard when closing a vault.
- Use browser autofill with KeeWebX Connect, with explicit access approval and session controls.

<details>
<summary>WebDAV connection help</summary>

If a browser blocks WebDAV, choose your server in **WebDAV connection help** to get settings for your app's origin. See the [self-host guide](docs/self-host.md#webdav-cross-origin-access).

<img src="screenshots/webdav-connection-help.png" alt="WebDAV connection help with a Nextcloud configuration and a Test again button" width="520">

</details>

<details>
<summary>WebDAV with browser sign-in (preview)</summary>

If your server has a separate sign-in page, enable **Also sign in through your browser** for that WebDAV connection. Complete any MFA prompts there, then unlock the vault locally in KeeWebX.

```mermaid
flowchart LR
    A["KeeWebX in your browser"] -->|Encrypted KDBX| B["Your sign-in gateway"]
    B --> C["Your WebDAV server"]
```

Cross-site sync depends on your browser’s cookie policy and your server’s CORS settings. See the [browser sign-in guide](docs/webdav-browser-sign-in.md) or the [Cloudflare Access and Tunnel example](docs/cloudflare-access.md).

<img src="screenshots/webdav-access.png" alt="WebDAV connection with browser sign-in enabled and a separate sign-in URL" width="390">

</details>

## Mesh and Headless (Beta)

Change a password on your phone and use it on your laptop. **Mesh** syncs encrypted vaults between trusted devices using decentralized peer-to-peer (P2P) technology. Your data stays under your control. With Mesh, KeeWebX never stores your vault on its servers.

KeeWebX 0.5 includes **Mesh (Beta)** as a built-in extension. Sync is off by default. Open **Mesh** to enable it. **Headless (Beta)** is a separate download that can keep encrypted backups on your own NAS or Mac mini. Keep an independent KDBX backup before trying either feature.

Once you enable device sync, the four connected dots open **Mesh** from the vault toolbar. **Settings** moves to **More**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screenshots/mesh-toolbar-dark.png">
  <img src="screenshots/mesh-toolbar-light.png" width="390" alt="The Mesh shortcut between Password generator and Lock on the phone toolbar">
</picture>

<p align="center">
  <img src="screenshots/mesh-devices.png" width="67%" alt="The desktop Mesh panel shows an iPhone and a Headless Mac mini online">
  &nbsp;
  <img src="screenshots/mesh-sharing.png" width="26%" alt="On a phone, Family is shared with all members, Personal stays private and Travel goes to backup only">
</p>

[Try Mesh (Beta) →](https://keewebx.app/app) · [Set up Mesh, check a backup and recover a vault](docs/mesh.md)

### Try it with a test vault

1. On both devices, open **Mesh → Devices** and enable device sync. For a new Mesh, choose **Create network** on a device you keep handy, like your phone. It becomes the network owner and approves new members.
2. On the new device, choose **Join existing network → Show QR code**. On the owner’s device, choose **Add device → Scan QR code**.
3. Check the device role and compare the codes. Confirm on both devices only if they match. You can also [scan in the other direction or use an invitation file](docs/mesh.md#connect-two-devices). Joining alone gives no access to private vaults.
4. Create and save a new test vault in your phone’s browser. Under **Mesh → Vaults**, choose **Share with all members**. On your laptop, open **Available vaults**, select the vault and unlock it. Edit a sample entry, save it and check the change on your phone.

### Choose what to share

The network owner manages membership. Each vault’s original owner controls sharing, even after network ownership changes. The available options depend on which devices have joined.

| Vault setting | Who receives a copy |
| --- | --- |
| **Private** | No Mesh member receives a new copy. |
| **Backup only** | Headless stores encrypted backups. Other browsers cannot download the vault through Mesh. |
| **Share with all members** | All current browser members can receive and edit the vault. Choose this only for devices you trust. |

New shares with all members include recent vault versions. They can contain old passwords and deleted items. Existing shares keep their previous history permissions. Stopping sharing cannot recall copies already received.

If you see **Device Sync · Deprecated**, open it to manage existing links. These devices don’t automatically join a Mesh. Check linked devices and local backups separately. They have their own switches even when you choose **Private**.

### Back up and recover a vault

Run [Headless 0.5.2 Beta 14](https://github.com/gynet/KeeWebX/releases/tag/v0.5.2-beta.14) on a [Linux or macOS device](companions/headless/README.md#install-or-upgrade) such as a NAS or Mac mini. Keep the original device online until Headless receives the backup and the vault owner’s permission to share it. Authorized devices can then [get the last backup and exchange edits](companions/headless/README.md#open-a-vault-while-its-original-browser-is-offline) while the original device is offline. An unlocked browser merges changes and flags conflicts for review.

- **Is my latest change backed up?** Save the vault and look for **Backup confirmed for this version**. **Online** only tells you the node is connected.
- **Can I recover without the original browser?** With automatic KDBX files enabled, copy the relevant files from the node’s `backups/` folder to a separate location. A member’s offline edits may be in a separate file. [Check the copies](docs/mesh.md#recover-from-disk) before replacing anything.

### Connections and relays

Mesh uses discovery services to help devices find each other. By default, devices connect directly. If a direct connection fails, a TURN relay can forward encrypted traffic without storing your vault.

On the official [stable](https://keewebx.app/app) and [Beta](https://beta.keewebx.app/app) sites, including web apps installed from either site (PWAs), you can opt in to **KeeWebX Relay (Beta)** under **Mesh → Settings**. Both devices must allow it. Downloaded copies, self-hosted sites and localhost support direct connections or [your own TURN server](docs/self-host.md#keewebx-mesh-on-restricted-networks).

## Run KeeWebX offline or self-host it

Download the ZIP or TAR.GZ archive from the [latest stable release](https://github.com/gynet/KeeWebX/releases/latest). Stable releases use the `keewebx-new-` prefix. Verify the matching SHA-256 checksum and extract the complete archive.

For **Beta testing**, choose a [pre-release](https://github.com/gynet/KeeWebX/releases) and download `keewebx-web-` for the browser or `keewebx-headless-` for your operating system and processor.

Double-click `index.html` and you're good to go. To run a local HTTP server instead, install [Node.js](https://nodejs.org/en/download) and run this command from the extracted folder.

```sh
npx http-server . -a 127.0.0.1 -p 8080
```

Open `http://127.0.0.1:8080/` in your browser.

Keep the HTML files and bundled assets together. HTTPS or localhost enables features that require a secure context. Passkeys also depend on browser and authenticator support. Direct `file://` use reads the bundled assets without a service worker and blocks communication with `keewebx.app` and its subdomains. Your configured WebDAV synchronization and other external services remain available. Website icons are downloaded directly instead of through an app server.

WebDAV and other optional network features still make requests when you use them from a downloaded copy.

The official web app checks for updates before you unlock a vault. On a [self-hosted HTTPS site](docs/self-host.md#updating-a-deployment), you choose when to deploy a release. The browser checks your own site for that release at startup. For local HTML, replace the entire extracted folder manually.

Built-in extensions, including Mesh, update with the app and keep your settings. KeeWebX Connect browser clients have their own release cycle.

Official marketplace packs can change only interface text or workspace colors. Enabled packs update independently of the app by default. In **Extensions → Installed**, select a pack to review updates, turn off **Automatic updates**, disable it or uninstall it. When a previous version is available, **Roll back** restores it and turns off automatic updates for that pack.

See [the self-host guide](docs/self-host.md) for deployment details.

The original interface is available in the [Classic v0.4.12 archive](https://github.com/gynet/keewebx/releases/tag/v0.4.12).

[Move a vault from KeeWeb](https://keewebx.app/keeweb-alternative)

## Browser extension

[KeeWebX Connect releases](https://github.com/gynet/keewebx/releases) provide browser autofill. Choose the app location in the extension, open and unlock a vault, then approve the connection in KeeWebX. Access can be limited to selected vaults and revoked from the app's extension settings.

For Chrome, Edge and Firefox, follow the [extension setup guide](extensions/connect/client/README.md#connect-to-the-web-app). Use `https://keewebx.app/app` for the hosted app. Replace old `/preview/` addresses. Setup and troubleshooting are also available in the extension's options, including before a connection succeeds.

For **iOS Safari with Userscripts**, install the experimental [KeeWebX Connect userscript](extensions/connect/client/userscript/README.md) and authorize your unlocked app once. Tap the key beside a login field and select an account, or enable single-match fill. The script first contacts the authorized App through the manager's local storage. If a local request fails, retry to use a temporary page that hands off a direct MessagePort and closes. Keep the App open so it can handle requests.

## KeePass compatibility

KeeWebX follows the [KeePass KDBX 4 specification](https://keepass.info/help/kb/kdbx.html). Edit a vault in your browser and open the same file on your desktop without converting it.

Some older KeeWeb vaults contain empty fields that can stop other apps from opening them. KeeWebX checks for known issues locally when you unlock a vault. Saving restores inherited group settings and fills in missing usage counts. If you imported a copy, choose **Download KDBX** to keep the corrected file outside your browser.

Our [compatibility tests](core/db/README.md#checking-the-kdbx-writer) check saved files against the [official KDBX 4.1 XML schema](https://keepass.info/help/download/KDBX_XML.xsd) and reopen them with an independent reader to verify the edits.

Taking a browser copy back to your desktop? [Download the edited KDBX file and check its history and attachments](docs/kdbx-round-trip.md) before replacing your original.

## Development

```sh
git clone https://github.com/gynet/keewebx.git
cd keewebx
bun install
bun run test
bun run build
```

The build writes the app to `dist/`. Serve that directory or run `bun run dev` to start the development server at `http://localhost:8085`.

| Directory | What’s inside |
| --- | --- |
| [core](core) | Browser app, KDBX engine, vault management and extension host |
| [shared](shared) | TypeScript libraries for cryptography, P2P connections, permissions, sync and backups |
| [extensions](extensions) | Linked Local File, WebDAV, Connect, Themes, Languages and KeeWebX Mesh |
| [companions](companions) | KeeWebX Headless CLI and encrypted revision storage |

See the [architecture guide](ARCHITECTURE.md) for package boundaries and tests.
For offline sync and multi-editor KDBX scenarios, see [Testing KeeWebX Mesh](extensions/keewebx-mesh/README.md).

## License and credits

[MIT](LICENSE). Project origins and acknowledgments include Antelle’s [KeeWeb](https://github.com/keeweb/keeweb) and [kdbxweb](https://github.com/keeweb/kdbxweb). See [third-party notices](THIRD-PARTY-LICENSES.md) for bundled dependencies.
