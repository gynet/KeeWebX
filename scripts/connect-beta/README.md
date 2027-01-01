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
nor a regular Mesh membership. Several App devices can return account suggestions.
Only the device you choose receives a fill request.

1. In the [Beta App](https://beta.keewebx.app/app), enable device sync and create
   or join a test Mesh. In **Connect**, enable browser connections and turn on
   **Autofill via Mesh**. This opt-in switch is off by default. Enable it on each
   App device that will take part.
2. Save a test vault in the browser. Set the **URL** of each matching test entry to
   `https://beta.keewebx.app/connect/demo.html`. The full path is required.
   Do not add a trailing slash, query string or fragment. Click the highlighted
   URL after pairing to select it for copying. Use a plain username and a
   protected dummy password. Enable search and Auto-Type.
3. In the requesting Firefox profile, open the [demo](https://beta.keewebx.app/connect/demo.html).
   Choose **Install the test userscript** and confirm in Violentmonkey. Return to the tab.
   If **Pair this browser** does not appear, check that **KeeWebX Connect Mesh Beta**
   is enabled for this tab, has access to `beta.keewebx.app` and uses the default or
   **Content** injection mode. Disable older experimental installers and select
   **Reload and check**.
4. On the network owner’s device, open **Mesh → Devices → Add device**.
   For networks that block direct WebRTC, first follow the [relay steps](#restricted-networks).
   In Firefox, optionally select **Remember this browser**. Choose **Show QR code**
   on either device and scan it from the other with **Scan QR code** in Mesh
   or **Scan owner QR** in Firefox. Both directions use the same pairing flow.
   Without a camera, expand **Private invitation code** below the owner's QR
   and paste it under **Enter invitation instead** in Firefox.
5. Check the network owner’s name and key suffix in Firefox and verify that
   KeeWebX shows autofill requests only. Compare the site and code on both
   screens. Confirm on both devices within two minutes. Cancel on any mismatch.
6. Authorize the browser on the **vault owner’s device**. This may differ from
   the network owner’s device. If the vault lists another device as
   **Original owner**, open the saved test vault on that device.
   - Under **Mesh → Devices → Mesh members** or **Connect → Connect devices**, match the last ten characters
     of **Connect browser** to the ones shown in Firefox. Choose
     **Manage autofill access** for that browser and select the open vault.
     This view lists open, saved vaults on that device. For received copies
     it shows availability and leaves permission changes to the original owner.
   - Alternatively, open **Mesh → Vaults**. If the test vault is collapsed,
     select its name or gear. Under **Allow Autofill**, check the browser
     with the matching suffix. Leave **Share with linked devices** off
     unless you also want two-way vault sync with those devices.
7. Expand **Devices** to see which devices are online. Leave both fields empty
   and choose **Find logins**. Compare the username, entry title, vault and
   approval device. To choose another copy of the same verified version, expand
   **Other approval devices**.
   - While results arrive, account labels are read-only. **Review available logins**
     stops waiting. You may miss changes on other devices.
   - Offline devices need no extra steps. If the responding devices show
     conflicting copies or KeeWebX cannot tell which is newer, check the
     login on the device first. For multiple copies, expand
     **Review devices**. Choose **Use this copy from** for the device you
     verified. Cancel if unsure.
8. Review the browser, site and account in KeeWebX. Choose **Allow once**.
   Only the selected device gets a fill request. Each request needs approval.
   The script never submits the form.

The same device can own the network and the vault. To test approval while the
owner is offline, first share the test vault with a trusted browser Member.
Accept and save that copy, then grant the Connect browser permission and let the
devices exchange the updates. Keep the Member’s App visible and its copy unlocked.
The Connect browser cannot sync, download or back up the vault.

## How device checks work

After pairing or restoring a remembered browser, the demo refreshes the signed
device list in the background. It can check previously verified devices right
away. While waiting for the first list it can check the paired network owner.
**Online** means the device signed a readiness reply on this connection.
It does not guarantee vault access or a matching entry.

No account query is sent before you click **Find logins**. The demo searches
only devices ready at that point. If none are ready yet, it waits for a signed
reply. Devices that connect later can join the next search. Suggestions require
a signed permission for this browser and vault. The picker shows each device’s
role and key suffix and prefers a direct connection for the same verified version.
The 45-second deadline covers search, selection and approval together.

The demo keeps scheduling hints in memory for ten seconds. It prioritizes recent
responders and may briefly skip silent devices. Unused connections close after
25 seconds. **Retry** checks known devices again. **Find logins** also starts
a new check if needed.

For a previous grant, the owner can choose **Allow account suggestions**.
To keep using it unchanged, choose **Use older fill-only access** and select
a device with exactly one matching entry. In that mode **Online** means a
signed presence probe succeeded in the last 30 seconds. A refusal never switches
devices or changes modes.

## Restricted networks

Desktop Firefox and the approving App each control their own TURN permission.
Before showing a QR code on the hosted Beta, open **Connection** on the demo
and choose **Use relay if direct connection fails** or **Relay only**. In the App, allow the relay under
**Mesh → Settings** on the network owner and each responding device. Start a
fresh pairing if you changed the setting during a scan. Keep both pages visible.

Discovery still needs to reach a signaling service. After the peers find each
other, **Direct only** (the default) uses direct WebRTC. **Relay only** skips direct
connections and stops if TURN is unavailable. With fallback enabled, if direct negotiation stalls, the
devices can switch to TURN after about four seconds. Initial discovery and
gathering the answer can take longer. A relay can see network addresses and
traffic timing. Signed identity checks, vault grants and approval still apply.

The demo stores only a relay preference for this setting. Temporary credentials
stay in memory. **Last connection** describes the most recently verified send,
which may be a directory or presence check. Use the path on an account choice
to check its specific device. A failed request never switches approval devices.
Older grants and the legacy fill flow remain available.

The static build has no official relay provider. The installer never requests
TURN credentials or network permissions. The hosted demo handles networking.

## Preview limits

The providing App allows ten searches per browser key in a rolling minute.
Lookup and older direct fills share that limit. Presence checks and approval
of an existing selection do not consume another search. The counter lives in
one App window and resets on reload. A lookup covers at most 32 authorized
vaults and 32 matches. Larger sets fail without returning a partial list.

The demo and the content script each check the original form and document.
Replacing an input or leaving the page cancels the request. The script has
no pairing store or account directory. Only the final approved login travels
over a temporary message port. The demo page and its origin must be trusted.
The picker does not protect against malicious code running on that origin.
Keep using disposable accounts. Never enter production credentials.

## If the request stops

- **Missing a device?** Keep KeeWebX open on the network owner’s device and
  choose **Missing a device? → Refresh devices**. This requests a new signed
  list and clears the short retry delay. The owner responds automatically.
- **Autofill via Mesh is off.** On the network owner’s device, choose
  **Open Connect settings**. Enable **Allow browser extension connections** and
  **Autofill via Mesh**, then scan a fresh code. No reset is needed.
- **No approval prompt.** Check the browser suffix and vault permission in
  step 6. Keep the selected provider in the foreground with the test vault
  saved and unlocked. Use a saved test
  entry whose URL is exactly `https://beta.keewebx.app/connect/demo.html`.
  The domain alone, the App URL and the built-in demo vault will not work.
- **No login shared.** An empty search only describes responding devices.
  The browser cannot determine whether a silent device is locked, offline or
  missing permission. Check access in KeeWebX on that device.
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
**Mesh → Devices**. Changes reach other devices when they
synchronize. A delivered password cannot be recalled.

## Enable on Beta

Use the normal Beta Web build with `KEEWEBX_CONNECT_MESH_BETA=1` and both
`KEEWEBX_NEW_EXTENSION=1` and `KEEWEBX_DEVICE_SYNC=1`. Deploy the resulting Web
bundle to **beta.keewebx.app** with its existing signing and Worker configuration.
Preserve the inline CSP hashes and apply the generated response headers. Verify that
`/connect/demo.html` and `/connect/keewebx-connect-mesh.user.js` serve the actual files
at those exact paths. No additional DNS or web service is needed.

For local checks run `bun test scripts/connect-beta/build.test.ts` and the
[Firefox lab](../../e2e/connect-mesh) with `--single-page`. The lab uses loopback
networking and synthetic data. Hosted relays and physical devices need separate testing.
