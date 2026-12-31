# KeeWebX Connect Mesh preview

Use **desktop Firefox with Violentmonkey** and a separate test Mesh for this
opt-in Beta preview. The script runs only on the demo page. **Use synthetic
data only.** The page can read filled values.

## Try one login

1. In the requesting Firefox profile, open [Connect](https://beta.keewebx.app/connect/demo.html).
   If prompted, choose **Install the test userscript** and confirm in Violentmonkey.
   Return to the original tab. It reloads once to pick up the script.
   If **Pair this browser** does not appear, check that Violentmonkey lists
   **KeeWebX Connect Mesh Beta** as enabled on this tab and has access to
   `beta.keewebx.app`. Leave the injection mode at its default so the script runs
   in the isolated content context. Choose **Reload and check**. The requesting browser
   does not need a vault or a regular Mesh membership. Keep the preview tab open.
   Disable any earlier experimental installer. The regular Connect installer is unchanged.
2. The Network Owner must also own the test vault. Use separate devices or profiles
   for the owner and approving Member. Introduce the Member and a test Headless node.
   Use the default discovery relays and a network that allows direct WebRTC.
3. Create one test entry with the exact URL `https://beta.keewebx.app/connect/demo.html`,
   a plain username and a protected dummy password. Enable search and Auto-Type.
   Share it via two-way vault sync. Accept, save and unlock the vault on both devices.
4. On the owner and Member devices, enable Mesh and browser connections. Open
   **Connect → One-time fill via Headless (Beta)**, select the unlocked vault and
   choose **Check access**. Select the same Headless node on both devices. On the
   owner device, select the trusted Member and verify both key suffixes.
5. Either side can scan. Choose the device with the more convenient camera.
   Live scanning requires camera support and permission on the scanning device.

   | Who scans? | Requesting browser on the demo page | Owner in KeeWebX Connect |
   | --- | --- | --- |
   | Owner | **Show QR code** | **Scan browser QR** |
   | Browser | **Scan owner QR** | **Show QR code** |

   If you cannot scan, choose **Show QR code** in the owner's Connect panel.
   Expand **Invitation** below the QR code and copy the private invitation.
   In the requesting browser, open **Enter invitation instead** and paste it.
6. Compare the site and code in the requesting browser and the owner's Connect
   panel. Confirm on both only if both match. Pairing alone does not authorize a fill.
7. The Member chooses **Receive one request**. The owner chooses **Authorize one
   attempt**. Once the preview is ready and the Member is listening the owner can go
   offline. The authorization lasts two minutes.
8. In the requesting browser, select **Fill test login**. The Member reviews the site and
   account and approves or denies within 45 seconds. Only the approved login is
   filled. The form never submits.

A reset, reload or closed tab ends this temporary pairing. To withdraw an outstanding
authorization, choose **Revoke on Headless** on the owner and wait for acknowledgment.
Revocation cannot recall a delivered login. Keep QR codes, invitations, comparison
codes and profiles private.

## Enable on Beta

Use the normal Beta Web build with `KEEWEBX_CONNECT_MESH_BETA=1` and both
`KEEWEBX_NEW_EXTENSION=1` and `KEEWEBX_DEVICE_SYNC=1`. Deploy the resulting Web
bundle to **beta.keewebx.app** with its existing signing and Worker configuration.
Preserve the inline CSP hashes and apply the generated response headers. Verify that
`/connect/demo.html` and `/connect/keewebx-connect-mesh.user.js` serve the actual files
at those exact paths. No additional DNS or web service is needed.

Use a separate test Headless built from the same revision. In `companions/headless`
run `bun run build:native`. Use a fresh profile and a new configuration file containing
`{"dir":"./connect-beta-data","name":"Connect Beta","connectQuery":true}`.
Start it with `./dist/keewebx-headless start --config /absolute/path/to/connect-beta.json`.
It forwards one authorized request over Mesh. The Member unlocks the vault and approves.
Keep existing profiles and nodes untouched.

For local checks run `bun test scripts/connect-beta/build.test.ts` and the
[Firefox lab](../../e2e/connect-mesh) with `--single-page`. The lab uses loopback
networking and synthetic data. Hosted relays and physical devices need separate testing.
