# KeeWebX Connect Mesh Userscript Beta 0.1.0-beta.1

Try one approved login in **desktop Firefox with Violentmonkey**. Use a new browser
profile, a separate test Mesh and a synthetic vault with a made-up password. This preview
requires the matching opt-in Beta App, companion and Headless build. Installing the
userscript alone will not enable it. The regular Connect installer is unchanged.

## What runs where

| Component | Role |
| --- | --- |
| Beta App | The owner pairs the client and chooses one unlocked vault, one trusted Member and one Headless node. |
| Companion | Holds a non-exportable signing key and pairing information in its own IndexedDB. Keeps the pending grant in memory. |
| Headless | Verifies a short-lived grant and forwards one request. It has no password or KDBX unlock key. |
| Member | Checks the vault and the current authorization, displays the exact site and account, and releases one login after approval. |
| Userscript | Runs only on the two test roots. Fills the original empty form and never submits it. |

The website can read filled values. Trust the browser, script manager, installed script,
companion origin and approving devices. A compromised companion can use its signing key
even when the key cannot be exported. A device signature cannot prove which tab is open.
Closing a tab or revoking permission cannot recall data already delivered. Nothing here
guarantees erasure of strings from browser memory. Keep invitations, codes, passwords,
profiles and database files out of logs and bug reports.

## Test one fill

1. Wait until the three Beta sites and a separate test Headless are ready. Verify the
   downloaded installer against SHA256SUMS.txt before installing it in Violentmonkey.
   Use its default content-world isolation. This separate script has no automatic updates.
2. Use different browser profiles or devices for the owner and Member. In this preview,
   the Network Owner must also own the test vault. Add the Member and the new Headless
   node to the test network. Keep all three connected until introductions finish.
   Use the default discovery relays and a network that permits direct WebRTC, ideally
   the same LAN. The companion has no TURN fallback.
3. Create one eligible entry with URL `https://login-beta.keewebx.app/`, a plain username
   and a protected dummy password. Leave Auto-Type and search enabled. Share the vault
   with the Member using two-way sync. Accept, save and unlock both copies. A separate
   import or backup-only permission cannot authorize a fill.
4. On both devices enable Mesh and browser connections. In Connect settings find
   **One-time fill via Headless (Beta)**, select the clean unlocked database and choose
   **Check access**. On the owner choose the intended node and Member, check their key
   suffixes and select **Invite browser**.
5. In the requesting Firefox profile open `https://connect-beta.keewebx.app/join` in a
   separate tab. Paste the invitation and choose **Pair browser**. Compare the site and
   codes on both devices, then confirm on both. Stop if anything differs.
6. On the Member select the same Headless node and **Receive one request**. Start receiving
   in the pairing tab too. Only then choose **Authorize one attempt** on the owner.
   Wait for the Headless acknowledgment and both receiving screens to be ready. The
   owner can now disconnect. Keep the pairing tab open and the Member online and unlocked.
7. Within two minutes of authorization open `https://login-beta.keewebx.app/` in the
   same Firefox profile. With both inputs empty, click **Fill with KeeWebX (Beta)**.
   Allow the companion popup. Check the site and account on the Member. Confirm within
   the 45-second request window. Return to inspect the fields. No form submission is needed.
8. Repeat with a fresh pairing to test **Deny** and **Revoke on Headless** during the
   prompt. Both fields must remain blank. Confirm the revocation receipt before relying
   on it. If the owner has closed its session, wait for expiry. **Forget pairing** removes
   local pairing data only. Close the temporary profile after testing.

Use one attempt at a time. If a request times out, authorization changes or the
Member locks, start over. There is no automatic direct-owner fallback. A missing,
ambiguous, expired or changed login cannot be silently selected.

## Beta operator guide

Use the exact GitHub tag `connect-mesh-userscript-v0.1.0-beta.1`. Use an isolated
checkout with the repository's pinned dependencies. Keep normal App and Legacy
release settings unchanged. The static bundle is separate from the App and Headless.

```sh
bun install --frozen-lockfile
bun run --filter @keewebx/db build
bun run scripts/connect-beta/build.ts /path/to/new-empty-output
bun test scripts/connect-beta/build.test.ts
```

For an existing Beta deployment pipeline export `KEEWEBX_NEW_EXTENSION=1`,
`KEEWEBX_DEVICE_SYNC=1` and `KEEWEBX_CONNECT_MESH_BETA=1` **during the UI build**.
Keep Beta's existing pack signing, Worker routing and version handling. The approval
panel requires the exact top-level origin `https://beta.keewebx.app`. Confirm that
the deployed build includes it. Preserve the previous Beta build for rollback.

* Publish only `sites/companion/` at `https://connect-beta.keewebx.app` and
  `sites/login/` at `https://login-beta.keewebx.app`. Use isolated static sites with
  no inherited cookies, analytics, Service Workers, scripts or HTML rewriting.
  Serve each index at `/`. Internally map companion `/join` to `join.html` without
  a redirect or trailing slash. Apply each site's `_headers` as response headers.
  Check CSP, framing denial, no-store, no referrer, same-origin resource policy and
  opener policy. A cross-origin popup needs its opener. Keep the script integrity hash.
* Build Headless from the same tag in `companions/headless` with `bun run build:native`.
  Use a dedicated test account, fresh private directory and explicit test config
  containing `{"dir":"./connect-beta-data","name":"Connect Beta","connectQuery":true}`.
  Use an absolute path to that new JSON file in
  `./dist/keewebx-headless start --config /absolute/path/to/connect-beta.json`.
  Follow the Headless pairing instructions for a new node. Leave existing nodes and
  profiles untouched. The query service runs inside Mesh and needs no public HTTP port.
* Verify the exact URLs, headers, installer digest, grant and refusal paths before
  inviting testers. If a site or permission is missing, stop the rollout. Restore
  only the previous Beta artifacts and stop the isolated test node on rollback.

The local E2E uses synthetic KDBX, real Firefox, Violentmonkey and WebRTC with
loopback discovery and an isolated native Headless transport. It does not establish
that the hosted sites, physical devices or external relays work on a particular network.
