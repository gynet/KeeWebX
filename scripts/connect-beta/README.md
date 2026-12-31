# KeeWebX Connect Mesh preview

Use **desktop Firefox with Violentmonkey** and a separate test Mesh for this
opt-in Beta preview. The script runs only on the demo page. **Use synthetic
data only.** The page can read filled values.

The KeeWebX App is the **provider**. The test browser is the **requester**.
Mesh connects them. Seeing a device in the list only means you can send it a
request. The vault owner chooses which browsers can use each vault, and the
provider asks for approval on every fill.

## Try one login

Start with two browser profiles or devices. One runs KeeWebX with an unlocked
test vault. The other runs the demo. The requesting browser needs neither a vault
nor a regular Mesh membership. Direct autofill works without Headless.

1. In the [Beta App](https://beta.keewebx.app/app), enable device sync and create
   or join a test Mesh. In **Connect**, enable browser connections and turn on
   **Autofill via Mesh**. This opt-in switch is off by default. Enable it on each
   App device that will take part.
2. Save a test vault in the browser with exactly one eligible entry for
   `https://beta.keewebx.app/connect/demo.html`. Use a plain username and a
   protected dummy password. Enable search and Auto-Type.
3. In the requesting Firefox profile, open the [demo](https://beta.keewebx.app/connect/demo.html).
   Choose **Install the test userscript** and confirm in Violentmonkey. Return to the tab.
   If **Pair this browser** does not appear, check that **KeeWebX Connect Mesh Beta**
   is enabled for this tab, has access to `beta.keewebx.app` and uses the default or
   **Content** injection mode. Disable older experimental installers and select
   **Reload and check**.
4. On the network owner’s device, open **Mesh → Devices → Add device**.
   In Firefox, optionally select **Remember this browser**. Choose **Show QR code**
   on either device and scan it from the other with **Scan QR code** in Mesh
   or **Scan owner QR** in Firefox. Both directions use the same pairing flow.
   Without a camera, expand **Private invitation code** below the owner's QR
   and paste it under **Enter invitation instead** in Firefox.
5. Check the network owner’s name and key suffix in Firefox and verify that
   KeeWebX shows autofill requests only. Compare the site and code on both
   screens. Confirm on both devices within two minutes. Cancel on any mismatch.
6. The vault owner opens **Mesh → Vaults**, expands the saved vault’s sharing
   settings and checks that browser under **Allow autofill requests**. Pairing
   alone grants no vault access. Keep the approving device online with KeeWebX
   visible and the vault unlocked.
7. If the list is missing or outdated, choose **Refresh devices** on the demo
   and **Send device list** for that browser under **Mesh → Devices** on the
   network owner. When several devices appear, select the intended one under
   **Request from** and verify its key suffix.
   Leave both fields empty and choose **Fill test login**. Review the browser,
   site and account in KeeWebX. Choose **Allow once** to fill that login. The
   script never submits the form. Every new fill needs fresh approval.

The same device can own the network and the vault. To test approval while the
owner is offline, first share the test vault with a trusted browser Member.
Accept and save that copy, then grant the Connect browser permission and let the
devices exchange the updates. Keep the Member’s App visible and its copy unlocked.
The Connect browser cannot sync, download or back up the vault.

## If the request stops

- **Autofill via Mesh is off.** On the network owner’s device, choose
  **Open Connect settings**. Enable **Allow browser extension connections** and
  **Autofill via Mesh**, then scan a fresh code. No reset is needed.
- **No approval prompt.** In **Mesh → Vaults → Allow autofill requests**,
  check the key suffix for this browser. Keep the selected provider in the
  foreground with the test vault saved and unlocked. Use one eligible test
  entry whose URL is exactly `https://beta.keewebx.app/connect/demo.html`.
  The domain alone, the App URL and the built-in demo vault will not work.
- **Not approved.** The browser gets the same refusal for a denied request,
  inaccessible vault, missing entry or ambiguous match. This keeps vault
  contents private. A new request always requires a new approval.
- **Timeout or interrupted connection.** Check the selected device and network.
  The test page supports direct connections. A fresh request does not need a
  new pairing while the existing pairing remains valid.

## Pairing and revocation

By default, reloading or closing the demo ends the local pairing. **Remember this
browser** stores the restricted pairing and device keys in IndexedDB on the same
Beta origin. The script receives no private key. Approval decisions and login
values are never part of the pairing. A non-exportable key can still be used by
code running on that origin. Use a disposable profile.

**Forget this browser** clears the local pairing. The network owner can remove
unused registrations to free up space when the eight-browser limit is reached. To stop access to one vault,
uncheck the browser in that vault’s sharing settings. To remove the browser
from the network, the network owner chooses **Remove → Confirm removal** under
**Mesh → Devices → Connect browsers**. Changes reach other devices when they
synchronize. A delivered password cannot be recalled.

## Advanced one-time delegation

For the older delegated test, open the advanced options under **Mesh → Devices**
and select **One-time fill via Headless (Beta)**. In the Firefox demo, expand
**Other connection options** and check **One-time fill via Headless** before
pairing. Use the one-time panel’s QR controls for this mode. It uses the
older Connect invitation format and disables **Remember this browser**.

Use a separate test Headless node and an owner device that owns both the network
and test vault. Share the vault with a trusted Member using two-way sync. Unlock
it on both devices. On each, choose **Check access** and select the same node.
On the owner, select the trusted Member and verify both key suffixes. Pair as
above using the one-time panel’s QR controls and confirm both codes. The Member
chooses **Receive one request** and the owner chooses **Authorize one attempt**.
After Headless acknowledges, the owner may go offline. Authorization lasts two
minutes. The Member reviews and approves one login from the unlocked vault.
To cancel early, choose **Revoke on Headless** and wait for acknowledgment.

## Enable on Beta

Use the normal Beta Web build with `KEEWEBX_CONNECT_MESH_BETA=1` and both
`KEEWEBX_NEW_EXTENSION=1` and `KEEWEBX_DEVICE_SYNC=1`. Deploy the resulting Web
bundle to **beta.keewebx.app** with its existing signing and Worker configuration.
Preserve the inline CSP hashes and apply the generated response headers. Verify that
`/connect/demo.html` and `/connect/keewebx-connect-mesh.user.js` serve the actual files
at those exact paths. No additional DNS or web service is needed.

Only the advanced delegation test needs a separate Headless built from the same revision. In `companions/headless`
run `bun run build:native`. Use a fresh profile and a new configuration file containing
`{"dir":"./connect-beta-data","name":"Connect Beta","connectQuery":true}`.
Start it with `./dist/keewebx-headless start --config /absolute/path/to/connect-beta.json`.
It forwards one authorized request over Mesh. The Member unlocks the vault and approves.
Keep existing profiles and nodes untouched.

For local checks run `bun test scripts/connect-beta/build.test.ts` and the
[Firefox lab](../../e2e/connect-mesh) with `--single-page`. The lab uses loopback
networking and synthetic data. Hosted relays and physical devices need separate testing.
